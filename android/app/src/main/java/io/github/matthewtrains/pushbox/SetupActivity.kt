package io.github.matthewtrains.pushbox

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import org.json.JSONObject
import java.io.IOException

/** Asks for the server address, token and device name, and saves them once the server accepts them. */
class SetupActivity : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        setContentView(R.layout.setup)
        findViewById<android.view.View>(R.id.root).padForSystemBars()
        val prefs = Prefs(this)
        val server = findViewById<EditText>(R.id.server)
        val token = findViewById<EditText>(R.id.token)
        val device = findViewById<EditText>(R.id.device)
        val error = findViewById<TextView>(R.id.error)
        val connect = findViewById<Button>(R.id.connect)
        if (state == null) {
            server.setText(prefs.server)
            token.setText(prefs.token)
            device.setText(prefs.device.ifEmpty { Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME) ?: Build.MODEL }.take(40))
            error.text = intent.getStringExtra("error")
        }
        connect.setOnClickListener {
            val tok = token.text.toString().trim()
            val name = device.text.toString().trim()
            val urls = Api.candidates(server.text.toString())
            if (urls.isEmpty() || tok.isEmpty() || name.isEmpty()) {
                error.text = "Fill in all three fields"
                return@setOnClickListener
            }
            connect.isEnabled = false
            error.text = ""
            background({
                val api = firstWorking(urls, tok)
                api.post("api/devices", JSONObject().put("name", name).put("type", "phone"))
                api.server.toString()
            }) { r ->
                connect.isEnabled = true
                r.onSuccess {
                    prefs.signIn(it, tok, name)
                    startActivity(Intent(this, MainActivity::class.java).putExtra("reload", true).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
                    finish()
                }.onFailure { error.text = it.text }
            }
        }
    }

    private fun firstWorking(urls: List<okhttp3.HttpUrl>, token: String): Api {
        var failure: Throwable = IOException("Can't reach the server")
        for (u in urls) {
            val api = Api(u, token)
            try {
                api.getObject("api/ping")
                try { api.getObject("api/app") } catch (e: ApiError) {
                    throw if (e.code == 404) ApiError(404, "This server is too old for the app. Update PushBox on the server first.") else e
                }
                return api
            } catch (e: ApiError) { throw e } catch (e: IOException) { failure = e }
        }
        throw failure
    }
}
