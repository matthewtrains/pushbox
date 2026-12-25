package io.github.matthewtrains.pushbox

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.Gravity
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject

/** Shows the server's own web page, with the native parts (menu, uploads, downloads) around it. */
class MainActivity : Activity() {
    private lateinit var prefs: Prefs
    private lateinit var web: WebView
    private lateinit var offline: View
    private var files: ValueCallback<Array<Uri>>? = null
    private var failed = false

    private var visible = false

    companion object { private const val PICK_FILES = 1 }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        prefs = Prefs(this)
        if (!prefs.ready) return openSetup()

        web = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            setBackgroundColor(getColor(R.color.panel))
            addJavascriptInterface(Bridge(), "PushBoxAndroid")
            webViewClient = Client()
            webChromeClient = Chrome()
            setDownloadListener { url, _, disposition, mime, _ -> download(url, disposition, mime) }
        }
        offline = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(getColor(R.color.panel))
            visibility = View.GONE
            addView(TextView(context).apply { text = "Can't reach your PushBox server"; textSize = 17f; gravity = Gravity.CENTER })
            addView(Button(context).apply { text = "Try again"; setOnClickListener { web.reload() } }, LinearLayout.LayoutParams(-2, -2))
            addView(Button(context).apply { text = "Server settings"; setOnClickListener { openSetup() } }, LinearLayout.LayoutParams(-2, -2))
        }
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.panel))
            padForSystemBars()
            addView(web, FrameLayout.LayoutParams(-1, -1))
            addView(offline, FrameLayout.LayoutParams(-1, -1))
        })
        web.loadUrl(prefs.server)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.getBooleanExtra("reload", false)) recreate()
    }

    override fun onStart() {
        super.onStart()
        if (!prefs.ready) return
        visible = true
        background({
            val api = Api(prefs)
            api.getObject("api/ping")
            Updater.check(this)
        }) { r ->
            r.onSuccess { u -> if (u != null && visible && prefs.offeredUpdate < u.versionCode) startActivity(Intent(this, UpdateActivity::class.java)) }
            r.onFailure { if (it is ApiError && it.code == 401) openSetup(it.text) }
        }
    }

    override fun onStop() { visible = false; super.onStop() }
    override fun onDestroy() { if (::web.isInitialized) web.destroy(); super.onDestroy() }

    // Back goes to the previous page, if any. Android 13 and later need to know that in advance.
    private var backCallback: OnBackInvokedCallback? = null
    private fun updateBack() {
        if (Build.VERSION.SDK_INT < 33) return
        val cb = backCallback
        if (web.canGoBack() && cb == null) {
            backCallback = OnBackInvokedCallback { web.goBack() }
                .also { onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, it) }
        } else if (!web.canGoBack() && cb != null) {
            onBackInvokedDispatcher.unregisterOnBackInvokedCallback(cb)
            backCallback = null
        }
    }
    @SuppressLint("GestureBackNavigation") // only called on Android 12 and earlier
    @Deprecated("The replacement needs AndroidX")
    override fun onBackPressed() { if (::web.isInitialized && web.canGoBack()) web.goBack() else moveTaskToBack(true) }

    private fun openSetup(error: String? = null) {
        startActivity(Intent(this, SetupActivity::class.java).putExtra("error", error))
        if (!::web.isInitialized) finish()
    }

    // ---- web page ----
    private fun isOurs(u: Uri): Boolean {
        val a = u.toString().toHttpUrlOrNull() ?: return false
        val b = prefs.server.toHttpUrlOrNull() ?: return false
        return a.scheme == b.scheme && a.host == b.host && a.port == b.port
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (isOurs(request.url)) return false
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url).addCategory(Intent.CATEGORY_BROWSABLE)) }
                .onFailure { toast("No app can open this link") }
            return true
        }
        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) = updateBack()
        override fun onPageStarted(view: WebView, url: String, icon: Bitmap?) { failed = false }
        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) { failed = true; offline.visibility = View.VISIBLE }
        }
        override fun onPageFinished(view: WebView, url: String) {
            if (failed) return
            offline.visibility = View.GONE
            if (!isOurs(Uri.parse(url))) return
            // Sign the page in with what was entered on the setup screen.
            val t = JSONObject.quote(prefs.token)
            val d = JSONObject.quote(prefs.device)
            view.evaluateJavascript(
                "if(location.pathname==='/'&&(localStorage.token!==$t||localStorage.device!==$d)){localStorage.token=$t;localStorage.device=$d;location.reload()}", null)
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            files?.onReceiveValue(null)
            files = callback
            val pick = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            return runCatching { startActivityForResult(pick, PICK_FILES) }.onFailure { files = null }.isSuccess
        }
    }

    @Deprecated("The replacement needs AndroidX")
    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        if (request != PICK_FILES) return
        val clip = data?.clipData
        val picked = when {
            result != RESULT_OK -> null
            clip != null -> Array(clip.itemCount) { clip.getItemAt(it).uri }
            else -> data?.data?.let { arrayOf(it) }
        }
        files?.onReceiveValue(picked)
        files = null
    }

    private fun download(url: String, disposition: String?, mime: String?) {
        val uri = Uri.parse(url)
        if (!isOurs(uri)) return
        val name = disposition?.substringAfter("filename*=UTF-8''", "")?.substringBefore(';')?.let(Uri::decode)
            ?.replace(Regex("[/\\\\:*?\"<>|\\p{Cntrl}]"), "_")?.trim('.', ' ')?.ifEmpty { null } ?: "pushbox-file"
        runCatching {
            getSystemService(DownloadManager::class.java).enqueue(DownloadManager.Request(uri).setTitle(name).setMimeType(mime)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name))
        }.onSuccess { toast("Downloading $name") }.onFailure { toast("Couldn't download $name") }
    }

    // ---- menu ----
    private inner class Bridge {
        /** Called by the page's ⋮ button. */
        @JavascriptInterface fun openMenu() { runOnUiThread { if (!isFinishing) menu() } }
    }

    private fun menu() {
        val items = listOf<Pair<String, () -> Unit>>(
            "Check for updates" to { startActivity(Intent(this, UpdateActivity::class.java)) },
            "Server, token and phone name" to { openSetup() },
            "Remove a device" to { removeDevice() },
            "Delete all pushes" to {
                confirm("Delete every push, on all devices?", "Delete") { call { it.delete("api/pushes") } }
            },
            "Sign out" to {
                confirm("Sign out of PushBox on this phone?", "Sign out") {
                    prefs.signOut()
                    web.evaluateJavascript("localStorage.clear()") { openSetup(); finish() }
                }
            },
        )
        AlertDialog.Builder(this).setTitle("PushBox ${appVersionName()}")
            .setItems(items.map { it.first }.toTypedArray()) { _, i -> items[i].second() }.show()
    }

    private fun removeDevice() = background({ Api(prefs).getArray("api/devices") }) { r ->
        r.onFailure { toast(it.text) }
        r.onSuccess { a ->
            val others = (0 until a.length()).map(a::getJSONObject).filter { it.getString("name") != prefs.device }
            if (others.isEmpty()) return@onSuccess toast("There are no other devices")
            AlertDialog.Builder(this).setTitle("Remove a device").setItems(others.map { it.getString("name") }.toTypedArray()) { _, i ->
                confirm("Remove ${others[i].getString("name")}?", "Remove") { call { it.delete("api/devices/" + others[i].getString("id")) } }
            }.show()
        }
    }
    private fun confirm(text: String, yes: String, then: () -> Unit) {
        AlertDialog.Builder(this).setMessage(text).setPositiveButton(yes) { _, _ -> then() }.setNegativeButton("Cancel", null).show()
    }
    private fun call(work: (Api) -> Unit) = background({ work(Api(prefs)) }) { r -> r.onFailure { toast(it.text) } }
    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()
}
