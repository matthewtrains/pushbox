package io.github.matthewtrains.pushbox

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.ProgressBar
import android.widget.TextView
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/**
 * The PushBox server carries the app version that belongs to it (GET /api/app), so updating the
 * server is what publishes an update. Android itself refuses an APK signed with another key.
 */
object Updater {
    class Update(val versionCode: Long, val versionName: String, val size: Long, val sha256: String)

    /** Returns the server's version of the app if it is newer than this one. */
    fun check(ctx: Context): Update? {
        val j = Api(Prefs(ctx)).getObject("api/app")
        if (!j.optBoolean("available")) return null
        val u = Update(j.getLong("versionCode"), j.getString("versionName"), j.getLong("size"), j.getString("sha256"))
        return u.takeIf { it.versionCode > ctx.appVersionCode() }
    }

    fun download(ctx: Context, u: Update, progress: (Int) -> Unit): File {
        val api = Api(Prefs(ctx))
        val file = File(ctx.cacheDir, "update.apk")
        val sha = MessageDigest.getInstance("SHA-256")
        api.open(api.request(api.url("api/app/apk")).build()).use { r ->
            file.outputStream().use { out ->
                val input = r.body.byteStream()
                val buf = ByteArray(64 * 1024)
                var done = 0L
                var shown = -1
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n); sha.update(buf, 0, n); done += n
                    if (done > u.size) break
                    val pc = (done * 100 / u.size).toInt()
                    if (pc != shown) { shown = pc; progress(pc) }
                }
            }
        }
        if (sha.digest().joinToString("") { "%02x".format(it) } != u.sha256) {
            file.delete()
            throw IOException("The download was damaged. Try again.")
        }
        return file
    }

    /** Hands the APK to Android. The answer comes to [InstallReceiver]; on success this process is replaced. */
    fun install(ctx: Context, file: File) {
        val installer = ctx.packageManager.packageInstaller
        for (old in installer.mySessions) runCatching { installer.abandonSession(old.sessionId) }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(ctx.packageName)
        params.setSize(file.length())
        // An app updating itself doesn't need the system's confirmation on Android 12 and later.
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        installer.openSession(installer.createSession(params)).use { s ->
            s.openWrite("pushbox", 0, file.length()).use { out -> file.inputStream().use { it.copyTo(out) }; s.fsync(out) }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            s.commit(PendingIntent.getBroadcast(ctx, 0, Intent(ctx, InstallReceiver::class.java), flags).intentSender)
        }
        file.delete()
    }

    /** Set by the update screen while it is open; called on the main thread. */
    var onFailed: ((String) -> Unit)? = null
}

class InstallReceiver : BroadcastReceiver() {
    @Suppress("DEPRECATION")
    override fun onReceive(ctx: Context, intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_SUCCESS -> {}
            PackageInstaller.STATUS_PENDING_USER_ACTION ->
                intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)?.let { ctx.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            PackageInstaller.STATUS_FAILURE_ABORTED -> Updater.onFailed?.invoke("The update was cancelled.")
            PackageInstaller.STATUS_FAILURE_CONFLICT -> Updater.onFailed?.invoke(
                "This update was signed with a different key, so Android won't install it over this app. Uninstall PushBox and install it again from your server.")
            PackageInstaller.STATUS_FAILURE_STORAGE -> Updater.onFailed?.invoke("There isn't enough free space.")
            else -> Updater.onFailed?.invoke("Android couldn't install the update: " + (intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "unknown error"))
        }
    }
}

/** Checks for an update, then downloads and installs it if the user says so. */
class UpdateActivity : Activity() {
    private lateinit var title: TextView
    private lateinit var text: TextView
    private lateinit var bar: ProgressBar
    private lateinit var yes: Button
    private lateinit var no: Button
    private var waitingForPermission: Updater.Update? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        setContentView(R.layout.progress)
        setFinishOnTouchOutside(false)
        title = findViewById(R.id.title); text = findViewById(R.id.text); bar = findViewById(R.id.bar)
        yes = findViewById(R.id.yes); no = findViewById(R.id.no)
        no.setOnClickListener { finish() }
        Updater.onFailed = { fail(it) }
        check()
    }
    override fun onDestroy() { if (isFinishing) Updater.onFailed = null; super.onDestroy() }

    private fun show(t: String, s: String, busy: Boolean, noText: String?, yesText: String?, onYes: () -> Unit = {}) {
        title.text = t; text.text = s
        bar.visibility = if (busy) View.VISIBLE else View.GONE
        bar.isIndeterminate = true
        no.visibility = if (noText == null) View.GONE else View.VISIBLE; no.text = noText
        yes.visibility = if (yesText == null) View.GONE else View.VISIBLE; yes.text = yesText
        yes.setOnClickListener { onYes() }
    }
    private fun fail(why: String) = show("Update failed", why, false, "Close", "Try again") { check() }

    private fun check() {
        show("Checking for updates", "This is version ${appVersionName()}.", true, "Cancel", null)
        background({ Updater.check(this) }) { r ->
            r.onFailure { fail(it.text) }
            r.onSuccess { u ->
                if (u == null) return@onSuccess show("PushBox is up to date", "This is version ${appVersionName()}. New versions come with your server's updates.", false, "Close", null)
                Prefs(this).offeredUpdate = u.versionCode
                show("Update available", "Version ${u.versionName} (${"%.1f".format(u.size / 1048576.0)} MB). You have ${appVersionName()}. PushBox closes to install it, then you can open it again.", false, "Later", "Update") { start(u) }
            }
        }
    }

    private fun start(u: Updater.Update) {
        if (!packageManager.canRequestPackageInstalls()) {
            waitingForPermission = u
            return show("One-time permission", "Android needs you to allow PushBox to install apps. Turn it on, then come back here.", false, "Cancel", "Open settings") {
                startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
            }
        }
        waitingForPermission = null
        show("Updating PushBox", "Downloading ${u.versionName}…", true, null, null)
        background({
            val f = Updater.download(this, u) { pc -> main.post { bar.isIndeterminate = false; bar.progress = pc } }
            main.post { bar.isIndeterminate = true; text.text = "Installing ${u.versionName}…" }
            Updater.install(this, f)
        }) { r -> r.onFailure { fail(it.text) } }
    }

    override fun onResume() {
        super.onResume()
        waitingForPermission?.let { if (packageManager.canRequestPackageInstalls()) start(it) }
    }
}
