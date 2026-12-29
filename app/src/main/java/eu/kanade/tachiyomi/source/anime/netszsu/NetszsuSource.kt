package eu.kanade.tachiyomi.source.anime.netszsu

import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.model.AnimeRelation
import eu.kanade.tachiyomi.animesource.model.AnimesPage
import eu.kanade.tachiyomi.animesource.model.Hoster
import eu.kanade.tachiyomi.animesource.model.SAnime
import eu.kanade.tachiyomi.animesource.model.SAnimeEpisodeUpdate
import eu.kanade.tachiyomi.animesource.model.SAnimeSeasonUpdate
import eu.kanade.tachiyomi.animesource.model.SEpisode
import eu.kanade.tachiyomi.animesource.model.Track
import eu.kanade.tachiyomi.animesource.model.Video
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.get
import java.net.URLEncoder

/**
 * Built-in source backed by the netszsu Termux engine
 * (http://127.0.0.1:8792 on the same device).
 *
 * Catalog data comes from the engine's AniList endpoints; episode
 * streams are resolved per-episode through the engine's batch search,
 * which itself uses learned site adapters, plain-HTTPS replay and
 * the VM (Flying Colors / dacify class) — no Chromium anywhere.
 * Provider packs learned on the Termux side are imported in-app
 * (More -> Import provider pack) and applied by the engine.
 */
class NetszsuSource : AnimeHttpSource() {

    override val name = "Netszsu"

    override val lang = "en"

    override val baseUrl = "http://127.0.0.1:8792"

    override val supportsLatest = true

    override val supportsRelatedAnime = false

    private suspend fun getJson(path: String): JsonObject = withContext(Dispatchers.IO) {
        // The embedded engine may still be starting (Chaquopy extract /
        // port takeover) on cold launch: retry transient failures.
        var lastError: Exception? = null
        repeat(4) { attempt ->
            try {
                val req = Request.Builder().url(baseUrl + path).headers(headers).build()
                return@withContext client.newCall(req).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    Json.parseToJsonElement(text).jsonObject
                }
            } catch (e: Exception) {
                lastError = e
                if (attempt < 3) delay(2000)
            }
        }
        throw lastError ?: Exception("request failed: $path")
    }

    private suspend fun postJson(path: String, bodyObj: JsonObject): JsonObject = withContext(Dispatchers.IO) {
        val body = bodyObj.toString().toRequestBody("application/json".toMediaType())
        val req = Request.Builder().url(baseUrl + path).post(body).headers(headers).build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            Json.parseToJsonElement(text).jsonObject
        }
    }

    private fun JsonObject.str(key: String): String? = this[key]?.jsonPrimitive?.contentOrNull

    private fun JsonObject.int(key: String): Int? = this[key]?.jsonPrimitive?.intOrNull

    private fun toSAnime(item: JsonObject): SAnime {
        val title = item.str("title")?.takeIf { it.isNotBlank() } ?: "Unknown"
        val total = item.int("episodes") ?: 0
        val aired = item.int("airedEpisodes") ?: total
        return SAnime.create().apply {
            this.title = title
            url = "netszsu://anime/${item.int("id") ?: 0}"
            thumbnail_url = item.str("cover")
            background_url = item.str("banner")?.takeIf { it.isNotBlank() }
            description = item.str("description")
            genre = item["genres"]?.jsonArray?.joinToString(", ") { it.jsonPrimitive.content }
            status = when (item.str("status")) {
                "RELEASING" -> SAnime.ONGOING
                "FINISHED" -> SAnime.COMPLETED
                "NOT_YET_RELEASED" -> SAnime.UPCOMING
                "CANCELLED" -> SAnime.CANCELLED
                "HIATUS" -> SAnime.ON_HIATUS
                else -> SAnime.UNKNOWN
            }
            author = null
            initialized = true
            memo = buildJsonObject {
                put("episodes", total)
                put("aired", aired)
                put("title", title)
            }
        }
    }

    private fun pageOf(arr: JsonArray, page: Int): AnimesPage {
        val all = arr.map { toSAnime(it.jsonObject) }
        val from = (page - 1) * PAGE_SIZE
        val slice = if (from >= all.size) emptyList() else all.subList(from, minOf(all.size, from + PAGE_SIZE))
        return AnimesPage(slice, all.size > from + PAGE_SIZE)
    }

    override suspend fun getPopularAnime(page: Int): AnimesPage {
        val arr = getJson("/api/anilist/popular?limit=50")["items"]?.jsonArray ?: JsonArray(emptyList())
        return pageOf(arr, page)
    }

    override suspend fun getLatestUpdates(page: Int): AnimesPage {
        val arr = getJson("/api/anilist/airing?limit=50")["items"]?.jsonArray ?: JsonArray(emptyList())
        return pageOf(arr, page)
    }

    override suspend fun getSearchAnime(page: Int, query: String, filters: eu.kanade.tachiyomi.animesource.model.AnimeFilterList): AnimesPage {
        val q = URLEncoder.encode(query, "UTF-8")
        val arr = getJson("/api/anilist/search?q=$q&limit=30")["items"]?.jsonArray ?: JsonArray(emptyList())
        return AnimesPage(arr.map { toSAnime(it.jsonObject) }, false)
    }

    private suspend fun fetchDetails(anime: SAnime): SAnime {
        val id = anime.url.substringAfterLast('/')
        val obj = runCatching { getJson("/api/anilist/id/$id")["item"]?.jsonObject }.getOrNull()
            ?: return anime
        return toSAnime(obj).apply { url = anime.url }
    }

    private fun buildEpisodes(details: SAnime): List<SEpisode> {
        val aired = details.memo["aired"]?.jsonPrimitive?.intOrNull ?: 0
        val total = details.memo["episodes"]?.jsonPrimitive?.intOrNull ?: 0
        val count = if (aired > 0) aired else total
        if (count <= 0) return emptyList()
        val animeId = details.url.substringAfterLast('/')
        val title = details.memo["title"]?.jsonPrimitive?.contentOrNull ?: details.title
        return (1..count).map { n ->
            SEpisode.create().apply {
                url = "netszsu://ep/$animeId/$n"
                name = "Episode $n"
                episode_number = n.toFloat()
                date_upload = 0
                memo = buildJsonObject { put("title", title) }
            }
        }
    }

    override suspend fun getAnimeEpisodeUpdate(
        anime: SAnime,
        episodes: List<SEpisode>,
        fetchDetails: Boolean,
        fetchEpisodes: Boolean,
    ): SAnimeEpisodeUpdate {
        val details = if (fetchDetails) fetchDetails(anime) else anime
        val eps = if (fetchEpisodes) buildEpisodes(details) else episodes
        return SAnimeEpisodeUpdate(details, eps)
    }

    override suspend fun getAnimeSeasonUpdate(
        anime: SAnime,
        seasons: List<SAnime>,
        fetchDetails: Boolean,
        fetchSeasons: Boolean,
    ): SAnimeSeasonUpdate {
        val details = if (fetchDetails) fetchDetails(anime) else anime
        return SAnimeSeasonUpdate(details, seasons)
    }

    override suspend fun getRelatedAnimeList(anime: SAnime): List<AnimeRelation> = emptyList()

    /** Diagnostic log: logcat + Downloads/netszsu-source.log (MediaStore,
     *  so it is readable without root / app-data access). */
    private fun diag(msg: String) {
        android.util.Log.i("NetszsuSource", msg)
        runCatching {
            synchronized(diagLock) {
                diagLines += "${System.currentTimeMillis()} $msg"
                if (diagLines.size > 400) diagLines.removeAt(0)
                writeDiagFile()
            }
        }
    }

    private fun writeDiagFile() {
        val app = Injekt.get<android.app.Application>()
        if (android.os.Build.VERSION.SDK_INT < 29) return
        val resolver = app.contentResolver
        var uri = diagUri
        if (uri == null) {
            val values = android.content.ContentValues().apply {
                put(android.provider.MediaStore.Downloads.DISPLAY_NAME, "netszsu-source.log")
                put(android.provider.MediaStore.Downloads.MIME_TYPE, "text/plain")
                put(android.provider.MediaStore.Downloads.RELATIVE_PATH, "Download")
            }
            uri = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            diagUri = uri
        }
        if (uri != null) {
            resolver.openFileDescriptor(uri, "wt")?.use { pfd ->
                java.io.FileOutputStream(pfd.fileDescriptor).use { out ->
                    out.write(diagLines.joinToString("\n").toByteArray(Charsets.UTF_8))
                }
            }
        }
    }

    /** Best AniList match for a title (used by library migration). */
    suspend fun matchAnime(title: String): JsonObject? {
        val q = URLEncoder.encode(title, "UTF-8")
        return runCatching { getJson("/api/anilist/match?name=$q")["item"]?.jsonObject }.getOrNull()
            ?.takeIf { it.int("id") != null }
    }

    override suspend fun getHosterList(episode: SEpisode): List<Hoster> {
        val title = episode.memo["title"]?.jsonPrimitive?.contentOrNull ?: episode.name
        val internal = buildJsonObject {
            put("url", episode.url)
            put("title", title)
        }.toString()
        // Resolve eagerly (non-lazy hoster): AniYomi never auto-loads
        // lazy hosters, so the player would sit on "no video" until the
        // user finds and taps the hoster row.  Eager resolution trades
        // that trap for one loading state while the engine works.
        val epNum = episode.url.substringAfterLast('/').toIntOrNull() ?: 1
        diag("getHosterList url=${episode.url} title=$title ep=$epNum")
        val videos = try {
            resolveVideos(episode.url, title, epNum)
        } catch (e: Exception) {
            diag("resolve FAILED: ${e.javaClass.simpleName}: ${e.message}")
            throw e
        }
        return listOf(
            Hoster(
                hosterUrl = episode.url,
                hosterName = "Netszsu",
                videoList = videos,
                internalData = internal,
                lazy = false,
            ),
        )
    }

    override suspend fun getVideoList(hoster: Hoster): List<Video> {
        val data = runCatching { Json.parseToJsonElement(hoster.internalData).jsonObject }.getOrNull()
            ?: JsonObject(emptyMap())
        val epNum = hoster.hosterUrl.substringAfterLast('/').toIntOrNull() ?: 1
        val title = data["title"]?.jsonPrimitive?.contentOrNull ?: "Anime"
        return resolveVideos(hoster.hosterUrl, title, epNum)
    }

    private suspend fun resolveVideos(episodeUrl: String, rawTitle: String, epNum: Int): List<Video> {
        var title = rawTitle.takeIf { it.isNotBlank() } ?: "Anime"
        // Episode memo can be lost when episodes are replayed from the
        // library DB (name falls back to "Episode N"): recover the real
        // title from the AniList id embedded in the episode URL.
        if (title.isBlank() || title.matches(Regex("(?i)episode\\s*\\d+"))) {
            val animeId = episodeUrl.removeSuffix("/$epNum").substringAfterLast('/')
            val recovered = runCatching {
                getJson("/api/anilist/id/$animeId")["item"]?.jsonObject?.str("title")
            }.getOrNull()
            if (!recovered.isNullOrBlank()) title = recovered
        }
        val query = "$title Episode $epNum"
        diag("resolve query=$query")

        val sitesArr = getJson("/api/sites?mode=anime")["sites"]?.jsonArray ?: JsonArray(emptyList())
        diag("sites=${sitesArr.size}")
        // Order sites by engine success stats (proven/fast first) and
        // cap the batch: 25 sites can exceed any sane player wait on
        // a phone CPU; the top sites by stats resolve most titles.
        val stats = runCatching { getJson("/api/sites/stats")["stats"]?.jsonObject }.getOrNull()
        val orderedSites = sitesArr.map { it.jsonObject }.sortedWith(
            compareByDescending<JsonObject> { site ->
                val st = stats?.get(site.str("url") ?: "")?.jsonObject
                st?.get("ok")?.jsonPrimitive?.content?.toIntOrNull() ?: 0
            }.thenBy { site ->
                val st = stats?.get(site.str("url") ?: "")?.jsonObject
                st?.get("avg")?.jsonPrimitive?.content?.toDoubleOrNull() ?: Double.MAX_VALUE
            },
        ).take(10)
        val sitesPayload = JsonArray(orderedSites.map { site ->
            buildJsonObject {
                put("name", site.str("name") ?: "")
                put("url", site.str("url") ?: "")
            }
        })
        val jobObj = postJson(
            "/api/batch",
            buildJsonObject {
                put("query", query)
                put("sites", sitesPayload)
                put("fast", true)
                put("episodes", false)
                put("limit", 10)
                put("early", true)
            },
        )
        val jobId = jobObj["job"]?.jsonPrimitive?.contentOrNull
            ?: throw Exception("Netszsu backend: no job id returned (${jobObj["error"]?.jsonPrimitive?.contentOrNull ?: jobObj})")
        diag("batch job=$jobId")
        var result: JsonObject? = null
        // Poll until terminal (break, don't burn the whole window),
        // tolerating transient request failures while the engine is
        // busy or restarting under us.
        var polls = 0
        while (result == null && polls < 150) {
            polls++
            delay(2000)
            val job = runCatching { getJson("/api/job/$jobId") }.getOrNull() ?: continue
            when (job["status"]?.jsonPrimitive?.contentOrNull) {
                "done", "error", "cancelled" -> result = job
            }
        }
        diag("poll done status=${result?.str("status")} after ${polls * 2}s")
        val sitesRes = result?.get("result")?.jsonObject?.get("sites")?.jsonArray
            ?: throw Exception("Netszsu backend: no result (job=${result?.str("status") ?: "timeout"})")
        val entries = sitesRes.map { it.jsonObject }
            .filter { it.str("error").isNullOrBlank() }
        // Pool every candidate (best + candidate list) across sites.
        // ExoPlayer can only play direct media kinds; iframe/embed
        // "best" rows are the fast tier's answer and must not win over
        // a direct stream from any site.
        val directKinds = setOf("mp4", "m3u8", "mpd", "webm", "audio")
        data class Pool(val obj: JsonObject, val elapsed: Double, val order: Int)
        val pool = mutableListOf<Pool>()
        var order = 0
        for (entry in entries) {
            // NB: contentOrNull is null for JSON numbers — use content.
            val elapsed = entry["elapsed"]?.jsonPrimitive?.content?.toDoubleOrNull()
                ?: Double.MAX_VALUE
            entry["best"]?.jsonObject?.let { pool += Pool(it, elapsed, order++) }
            entry["candidates"]?.jsonArray?.forEach { c ->
                runCatching { pool += Pool(c.jsonObject, elapsed, order++) }
            }
        }
        val playable = pool.filter { p ->
            val u = p.obj.str("url") ?: ""
            u.startsWith("http") && (p.obj.str("kind") ?: "") in directKinds
        }
        // Honest failure over a guaranteed-dead iframe hand-off: if no
        // direct-media candidate exists, say what was found instead of
        // giving the player an HTML embed it cannot render.
        if (playable.isEmpty()) {
            val kinds = pool.groupingBy { it.obj.str("kind") ?: "?" }.eachCount()
            val msg = "No direct stream found on Netszsu backend (candidates: $kinds)"
            diag(msg)
            throw Exception(msg)
        }
        val ranked = playable.sortedWith(compareBy<Pool>({ it.elapsed }, { it.order }))
        diag("chosen rank0 kind=${ranked[0].obj.str("kind")} pool=${pool.size} direct=${playable.size}")
        fun subsOf(obj: JsonObject): List<Track> =
            obj["meta"]?.jsonObject?.get("subtitles")?.jsonArray?.mapNotNull { sub ->
                val so = sub.jsonObject
                val surl = so.str("url") ?: return@mapNotNull null
                if (!surl.startsWith("http")) return@mapNotNull null
                Track(url = surl, lang = so.str("lang") ?: "")
            } ?: emptyList()
        // Report-level subtitles are flattened onto each entry's best
        // candidate; borrow them for candidates carrying none.
        var borrowedSubs = emptyList<Track>()
        for (entry in entries) {
            val b = entry["best"]?.jsonObject ?: continue
            borrowedSubs = subsOf(b)
            if (borrowedSubs.isNotEmpty()) break
        }
        fun headersOf(obj: JsonObject): okhttp3.Headers? = runCatching {
            val ctx = obj["ctx"]?.jsonObject
            val hb = okhttp3.Headers.Builder()
            ctx?.str("user_agent")?.takeIf { it.isNotBlank() }?.let { hb.add("User-Agent", it) }
            ctx?.str("referer")?.takeIf { it.isNotBlank() }?.let { hb.add("Referer", it) }
            ctx?.str("origin")?.takeIf { it.isNotBlank() }?.let { hb.add("Origin", it) }
            ctx?.get("cookies")?.jsonObject?.takeIf { it.isNotEmpty() }?.let { cookies ->
                hb.add("Cookie", cookies.entries.joinToString("; ") { (k, v) -> "$k=${v.jsonPrimitive.content}" })
            }
            ctx?.get("headers")?.jsonObject?.forEach { (k, v) ->
                runCatching { hb.add(k, v.jsonPrimitive.content) }
            }
            hb.build()
        }.getOrNull()
        // Route playback through the engine's localhost proxy: the
        // engine fetches with its proven transports (curl/OkHttp
        // bridge + captured ctx), while mpv/ExoPlayer only ever talk
        // to 127.0.0.1.  Direct CDN URLs 403 in mpv (UA/TLS
        // fingerprint allowlists) even when the engine verified the
        // same URL moments earlier.
        suspend fun proxiedUrl(u: String, obj: JsonObject): String {
            val ctx = obj["ctx"]?.jsonObject ?: JsonObject(emptyMap())
            val registered = runCatching {
                postJson(
                    "/api/stream/context",
                    buildJsonObject {
                        put("url", u)
                        put("ctx", ctx)
                    },
                )["id"]?.jsonPrimitive?.contentOrNull
            }.getOrNull()
            if (registered.isNullOrBlank()) return u
            val encoded = URLEncoder.encode(u, "UTF-8").replace("+", "%20")
            return "$baseUrl/pr/$registered/$encoded/"
        }
        // Up to three distinct direct streams: the player auto-picks
        // the first, the rest stay selectable when a CDN rejects one.
        val seen = mutableSetOf<String>()
        val videos = ranked.take(6).mapNotNull { p ->
            val u = p.obj.str("url") ?: return@mapNotNull null
            if (!seen.add(u)) return@mapNotNull null
            val own = subsOf(p.obj)
            val ctxUa = p.obj["ctx"]?.jsonObject?.str("user_agent")?.takeIf { it.isNotBlank() }
            Video(
                videoUrl = proxiedUrl(u, p.obj),
                videoTitle = p.obj.str("quality")?.takeIf { it.isNotBlank() }
                    ?: p.obj.str("kind")?.takeIf { it.isNotBlank() } ?: "Netszsu",
                headers = headersOf(p.obj),
                subtitleTracks = if (own.isNotEmpty()) own else borrowedSubs,
                mpvArgs = if (ctxUa != null) listOf("user-agent" to ctxUa) else emptyList(),
            )
        }.take(3)
        diag("returning ${videos.size} video(s)")
        return videos
    }

    companion object {
        private const val PAGE_SIZE = 50
        private val diagLock = Any()
        private val diagLines = mutableListOf<String>()
        private var diagUri: android.net.Uri? = null
    }
}
