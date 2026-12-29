package eu.kanade.tachiyomi.source.anime.netszsu

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import com.chaquo.python.Kwarg
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import com.mediafinder.shell.TokenService
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.system.exitProcess

/**
 * Embedded netszsu backend for the standalone AniYomi build.
 *
 * Mirrors the embedded shell app: Chaquopy CPython serves the
 * mediafinder engine on 127.0.0.1:8792, libnode runs the VM/MITM
 * host for dacify-class extraction, and the Java TokenService
 * (WebView) mints vidrift tokens.  There is NO Chromium in this
 * build: the Python engine runs browserless (HTTP tiers, learned
 * replay, VM) via MF_DISABLE_BROWSER=1, and the Playwright package
 * is an import stub.
 */
object NetszsuBackend {

    init {
        try {
            System.loadLibrary("native-lib")
        } catch (t: Throwable) {
        }
        try {
            System.loadLibrary("node")
        } catch (t: Throwable) {
        }
    }

    /** JNI bridge into libnode (see embedded cpp/native-lib.cpp). */
    @JvmStatic
    external fun startNodeWithArguments(arguments: Array<String>): Int

    private val pythonStarted = AtomicBoolean(false)
    private val nodeStarted = AtomicBoolean(false)
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var nodeDir: File? = null

    @Volatile
    private var mitmPort = 0

    @Volatile
    private var nodeApiPort = 0

    private var tokenService: TokenService? = null

    fun start(context: Context) {
        val app = context.applicationContext
        try {
            if (tokenService == null) {
                tokenService = TokenService().also { it.start(8799) }
            }
        } catch (t: Throwable) {
        }
        try {
            if (context is android.app.Activity) {
                com.mediafinder.shell.TokenResolve.attach(context)
            }
        } catch (t: Throwable) {
        }
        blog(app, "backend start requested")
        Thread {
            try {
                prepareNodeDir(app)
                pickPortsAndWriteNodehost(app)
                startNodeOnce()
                blog(app, "node host started (mitm=$mitmPort api=$nodeApiPort)")
            } catch (t: Throwable) {
                blog(app, "node host failed: $t")
            }
            startPythonOnce(app)
        }.start()
    }

    private fun externalFilesDir(context: Context): File {
        val d = context.getExternalFilesDir(null)
        return d ?: context.filesDir
    }

    /** Append-only diagnostic log (Android/data/.../files/netszsu-backend.log). */
    fun blog(context: Context, msg: String) {
        try {
            android.util.Log.i("NetszsuBackend", msg)
            val dir = externalFilesDir(context)
            dir.mkdirs()
            FileOutputStream(File(dir, "netszsu-backend.log"), true).use { out ->
                out.write(("${System.currentTimeMillis()} $msg\n").toByteArray(StandardCharsets.UTF_8))
            }
        } catch (t: Throwable) {
        }
    }

    private fun currentVersionCode(context: Context): Int {
        return try {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(context.packageName, 0).versionCode
        } catch (e: Exception) {
            0
        }
    }

    private fun readTextFile(f: File): String {
        val out = ByteArrayOutputStream()
        FileInputStream(f).use { input ->
            val buf = ByteArray(4096)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                out.write(buf, 0, n)
            }
        }
        return out.toString("UTF-8")
    }

    private fun copyStream(input: InputStream, out: OutputStream) {
        val buf = ByteArray(8192)
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            out.write(buf, 0, n)
        }
    }

    private fun deleteRecursively(f: File?) {
        if (f == null || !f.exists()) return
        if (f.isDirectory) {
            f.listFiles()?.forEach { deleteRecursively(it) }
        }
        f.delete()
    }

    private fun copyAssetDir(context: Context, assetPath: String, destFile: File) {
        val entries = context.assets.list(assetPath)
        if (entries == null || entries.isEmpty()) {
            var input: InputStream? = null
            try {
                input = context.assets.open(assetPath)
            } catch (e: Exception) {
            }
            if (input != null) {
                destFile.parentFile?.mkdirs()
                input.use { inp ->
                    FileOutputStream(destFile).use { out -> copyStream(inp, out) }
                }
            } else {
                destFile.mkdirs()
            }
            return
        }
        destFile.mkdirs()
        for (e in entries) {
            copyAssetDir(context, assetPath + "/" + e, File(destFile, e))
        }
    }

    private fun prepareNodeDir(context: Context) {
        val dir = File(context.filesDir, "node-current")
        nodeDir = dir
        val marker = File(dir, ".asset-version")
        val want = currentVersionCode(context).toString()
        var have = ""
        try {
            if (marker.isFile()) have = readTextFile(marker).trim()
        } catch (e: Exception) {
        }
        if (!File(dir, "main.js").isFile() || want != have) {
            deleteRecursively(dir)
            copyAssetDir(context, "node", dir)
            try {
                FileOutputStream(marker).use { out ->
                    out.write(want.toByteArray(StandardCharsets.UTF_8))
                }
            } catch (e: Exception) {
            }
        }
    }

    private fun freePort(): Int {
        ServerSocket(0).use { ss -> return ss.localPort }
    }

    private fun pickPortsAndWriteNodehost(context: Context) {
        if (mitmPort == 0) mitmPort = freePort()
        if (nodeApiPort == 0) nodeApiPort = freePort()
        val dir = externalFilesDir(context)
        dir.mkdirs()
        val j = org.json.JSONObject()
        j.put("port", nodeApiPort)
        j.put("mitmPort", mitmPort)
        FileOutputStream(File(dir, "nodehost.json")).use { out ->
            out.write(j.toString().toByteArray(StandardCharsets.UTF_8))
        }
    }

    private fun startNodeOnce() {
        if (!nodeStarted.compareAndSet(false, true)) return
        val mp = mitmPort
        val ap = nodeApiPort
        val nd = nodeDir ?: return
        Thread {
            try {
                startNodeWithArguments(
                    arrayOf(
                        "node",
                        File(nd, "main.js").absolutePath,
                        mp.toString(),
                        File(nd, "mitm-ca").absolutePath,
                        ap.toString(),
                    ),
                )
            } catch (t: Throwable) {
                nodeStarted.set(false)
            }
        }.start()
    }

    private fun ensurePython(context: Context): Python {
        // Start with AndroidPlatform FIRST: Python.getInstance() alone
        // lazily creates a GenericPlatform instance (this Chaquopy
        // version does not throw), after which every getModule call
        // fails with "Cannot use GenericPlatform on Android".
        try {
            Python.start(AndroidPlatform(context))
        } catch (t: Throwable) {
            // Already started (retry loop / pack apply): reuse it.
        }
        return Python.getInstance()
    }

    private fun startPythonOnce(context: Context) {
        if (!pythonStarted.compareAndSet(false, true)) return
        Thread {
            // Retry loop: port 8792 may briefly belong to the Termux
            // engine (same device).  When that process dies (LMK when
            // this app is foregrounded), the embedded engine must take
            // the port over instead of staying dead until relaunch.
            while (true) {
                try {
                    val py = ensurePython(context)
                    try {
                        val builtins = py.getModule("builtins")
                        val osModule = py.getModule("os")
                        osModule.callAttr("putenv", "MF_DISABLE_BROWSER", "1")
                        val environ = builtins.callAttr("getattr", osModule, "environ")
                        environ.callAttr("__setitem__", "MF_DISABLE_BROWSER", "1")
                        val envVal = environ.callAttr("get", "MF_DISABLE_BROWSER")
                        blog(context, "MF_DISABLE_BROWSER=$envVal")
                    } catch (t: Throwable) {
                        blog(context, "setting MF_DISABLE_BROWSER failed: $t")
                    }
                    val mediaDir = File(context.filesDir, "media")
                    mediaDir.mkdirs()
                    blog(context, "starting embedded engine on 127.0.0.1:8792")
                    py.getModule("mediafinder.player.server").callAttr(
                        "serve",
                        mediaDir.absolutePath,
                        Kwarg("host", "127.0.0.1"),
                        Kwarg("port", 8792),
                        Kwarg("open_browser", false),
                    )
                    blog(context, "embedded engine exited cleanly")
                    break
                } catch (t: Throwable) {
                    blog(context, "python engine failed (retrying in 4s): $t")
                    try {
                        Thread.sleep(4000)
                    } catch (e: InterruptedException) {
                        break
                    }
                }
            }
            pythonStarted.set(false)
        }.start()
    }

    private fun appliedVersionFile(context: Context): File {
        return File(externalFilesDir(context), "pack-version.txt")
    }

    private fun nodeDirPath(context: Context): String {
        val nd = nodeDir ?: File(context.filesDir, "node-current")
        return nd.absolutePath
    }

    private fun toast(context: Context, msg: String) {
        mainHandler.post {
            try {
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            } catch (t: Throwable) {
            }
        }
    }

    private fun restartApp(context: Context) {
        try {
            val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
            if (intent != null) {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                val pi = PendingIntent.getActivity(
                    context, 0, intent,
                    PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE,
                )
                val am = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                am?.set(AlarmManager.RTC, System.currentTimeMillis() + 600, pi)
            }
        } catch (t: Throwable) {
        }
        exitProcess(0)
    }

    /** Runs on a background thread; restarts the app on success. */
    fun applyPackAndRestart(context: Context, zip: File) {
        val app = context.applicationContext
        Thread {
            val res: String = try {
                val py = ensurePython(app)
                py.getModule("packapply").callAttr(
                    "apply_pack_zip",
                    zip.absolutePath,
                    "",
                    nodeDirPath(app),
                    appliedVersionFile(app).absolutePath,
                ).toString()
            } catch (t: Throwable) {
                "error: $t"
            }
            if (res.startsWith("ok")) {
                toast(app, "API pack updated ($res) - restarting...")
                mainHandler.postDelayed({ restartApp(app) }, 900)
            } else {
                toast(app, "Pack rejected: $res")
            }
        }.start()
    }
}
