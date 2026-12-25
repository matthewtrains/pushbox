package io.github.matthewtrains.pushbox

import android.app.Activity
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.WindowInsets
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** What the user entered on the setup screen, plus a little state. Excluded from backups. */
class Prefs(ctx: Context) {
    private val p = ctx.applicationContext.getSharedPreferences("pushbox", Context.MODE_PRIVATE)
    val server get() = p.getString("server", "")!!
    val token get() = p.getString("token", "")!!
    val device get() = p.getString("device", "")!!
    val ready get() = server.isNotEmpty() && token.isNotEmpty() && device.isNotEmpty()
    /** Newest update the user has already been told about. */
    var offeredUpdate get() = p.getLong("offeredUpdate", 0); set(v) = p.edit().putLong("offeredUpdate", v).apply()

    fun signIn(server: String, token: String, device: String) {
        val e = p.edit().putString("server", server).putString("token", token).putString("device", device)
        if (server != this.server) e.remove("offeredUpdate")
        e.commit()
    }
    fun signOut() { p.edit().clear().commit() }
}

class ApiError(val code: Int, message: String) : IOException(message)

/** Calls to the PushBox server. All of these block, so use them from [background]. */
class Api(val server: HttpUrl, private val token: String) {
    constructor(p: Prefs) : this(p.server.toHttpUrlOrNull() ?: throw IOException("No server set"), p.token)

    fun url(path: String, vararg query: Pair<String, String>): HttpUrl {
        val b = server.newBuilder().addPathSegments(path)
        for ((k, v) in query) b.addQueryParameter(k, v)
        return b.build()
    }
    fun request(url: HttpUrl) = Request.Builder().url(url).header("Authorization", "Bearer $token")

    /** Returns a successful response, which the caller must close. */
    fun open(req: Request): Response {
        val r = http.newCall(req).execute()
        if (r.isSuccessful) return r
        val msg = r.use { runCatching { JSONObject(it.body.string()).getString("error") }.getOrNull() }
        throw ApiError(r.code, if (r.code == 401) "The server rejected the token" else msg ?: "The server answered with error ${r.code}")
    }
    private fun json(req: Request): Any = open(req).use { r ->
        val v = runCatching { JSONTokener(r.body.string()).nextValue() }.getOrNull()
        if (v is JSONObject || v is JSONArray) v else throw IOException("That address doesn't look like a PushBox server")
    }
    fun getObject(path: String) = json(request(url(path)).build()) as? JSONObject ?: throw IOException("Unexpected answer from the server")
    fun getArray(path: String, vararg q: Pair<String, String>) =
        json(request(url(path, *q)).build()) as? JSONArray ?: throw IOException("Unexpected answer from the server")
    fun post(path: String, body: JSONObject) = post(url(path), body.toString().toRequestBody("application/json".toMediaType()))
    fun post(url: HttpUrl, body: RequestBody) = json(request(url).post(body).build()) as JSONObject
    fun delete(path: String) { open(request(url(path)).delete().build()).close() }

    companion object {
        val http: OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).writeTimeout(60, TimeUnit.SECONDS).build()

        /** Accepts "192.168.1.5:8080" or a full address; without a scheme, https is tried before http. */
        fun candidates(input: String): List<HttpUrl> {
            val s = input.trim().trimEnd('/')
            val all = if (s.contains("://")) listOf(s) else listOf("https://$s", "http://$s")
            return all.mapNotNull { it.toHttpUrlOrNull() }
        }
    }
}

val main = Handler(Looper.getMainLooper())
private val pool = Executors.newCachedThreadPool()

/** Runs [work] off the main thread, then [done] on it unless the activity has gone. */
fun <T> Activity.background(work: () -> T, done: (Result<T>) -> Unit) {
    pool.execute {
        val r = runCatching(work)
        main.post { if (!isDestroyed && !isFinishing) done(r) }
    }
}
fun io(work: () -> Unit) = pool.execute { runCatching(work) }

val Throwable.text get() = when (this) {
    is ApiError -> message!!
    is java.net.UnknownHostException, is java.net.ConnectException, is java.net.SocketTimeoutException -> "Can't reach the server"
    else -> message ?: "Something went wrong"
}

fun Context.appVersionCode(): Long = packageManager.getPackageInfo(packageName, 0).longVersionCode
fun Context.appVersionName(): String = packageManager.getPackageInfo(packageName, 0).versionName ?: ""

/** Android 15 and later draw apps behind the system bars and the keyboard, so pad for them. */
fun View.padForSystemBars() {
    if (Build.VERSION.SDK_INT < 35) return
    setOnApplyWindowInsetsListener { v, insets ->
        val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
        v.setPadding(i.left, i.top, i.right, i.bottom)
        WindowInsets.CONSUMED
    }
}
