package io.github.matthewtrains.pushbox

import android.app.Activity
import android.app.AlertDialog
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.view.View
import android.widget.TextView
import android.widget.Toast
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody
import okio.BufferedSink
import okio.source
import org.json.JSONObject
import java.io.IOException

/** PushBox in Android's share menu: pick a device, then send the shared text or files. */
class ShareActivity : Activity() {
    private lateinit var prefs: Prefs

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        prefs = Prefs(this)
        if (!prefs.ready) {
            Toast.makeText(this, "Connect PushBox to your server first", Toast.LENGTH_LONG).show()
            startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return finish()
        }
        setContentView(R.layout.progress)
        setFinishOnTouchOutside(false)
        findViewById<TextView>(R.id.title).text = "PushBox"
        findViewById<View>(R.id.no).visibility = View.GONE
        findViewById<View>(R.id.yes).visibility = View.GONE
        status("Connecting…")
        background({ Api(prefs).getArray("api/devices") }) { r ->
            r.onFailure { fail(it) }
            r.onSuccess { a ->
                val names = (0 until a.length()).map { a.getJSONObject(it).getString("name") }.filter { it != prefs.device }
                AlertDialog.Builder(this).setTitle("Send to").setItems((listOf("All devices") + names).toTypedArray()) { _, i -> send(if (i == 0) null else names[i - 1]) }
                    .setOnCancelListener { finish() }.show()
            }
        }
    }

    private fun status(s: String) { findViewById<TextView>(R.id.text).text = s }
    private fun fail(e: Throwable) {
        AlertDialog.Builder(this).setTitle("Not sent").setMessage(e.text).setPositiveButton("Close", null).setOnDismissListener { finish() }.show()
    }

    @Suppress("DEPRECATION")
    private fun send(target: String?) {
        // Only content: links. A file: link from another app could point at this app's own private data.
        val uris = (if (intent.action == Intent.ACTION_SEND_MULTIPLE) intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
            else listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))).filter { it.scheme == ContentResolver.SCHEME_CONTENT }
        val shared = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty()
        status("Sending…")
        background({
            val api = Api(prefs)
            fun push(p: JSONObject) = api.post("api/pushes", p.put("source", prefs.device).put("target", target ?: JSONObject.NULL))
            if (uris.isEmpty() && shared.isEmpty()) throw IOException("There was nothing to send")
            uris.forEachIndexed { i, uri ->
                val (name, size) = describe(uri)
                main.post { status(if (uris.size == 1) "Sending $name…" else "Sending ${i + 1} of ${uris.size}…") }
                val file = api.post(api.url("api/upload", "name" to name), UriBody(uri, size))
                push(JSONObject().put("type", "file").put("file", file).put("body", if (i == 0) shared else ""))
            }
            if (uris.isEmpty()) {
                val url = Regex("https?://\\S+").find(shared)?.value.orEmpty()
                push(JSONObject().put("type", if (url.isEmpty()) "note" else "link").put("title", subject)
                    .put("url", url).put("body", if (url.isEmpty()) shared else shared.replace(url, "").trim()))
            }
        }) { r ->
            r.onFailure { fail(it) }
            r.onSuccess { Toast.makeText(this, "Sent to ${target ?: "all devices"}", Toast.LENGTH_SHORT).show(); finish() }
        }
    }

    private fun describe(uri: Uri): Pair<String, Long> {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) return (c.getString(0) ?: "file") to (if (c.isNull(1)) -1 else c.getLong(1))
        }
        return "file" to -1
    }

    private inner class UriBody(private val uri: Uri, private val size: Long) : RequestBody() {
        override fun contentType(): MediaType? = (contentResolver.getType(uri) ?: "application/octet-stream").toMediaTypeOrNull()
        override fun contentLength() = -1L // the size a provider reports can be wrong, which would break the upload
        override fun writeTo(sink: BufferedSink) {
            (contentResolver.openInputStream(uri) ?: throw IOException("Couldn't read the file")).source().use { sink.writeAll(it) }
        }
    }
}
