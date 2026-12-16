/* =====================================================================
   SeasideBridge — let the Atelier use SEASIDE as a relay to the Mac's engines.

   SEASIDE already knows the Mac's address and engine payload shapes.
   This module lets the Atelier ask SEASIDE for that information and
   relay generation requests through it.

   For now this talks to SEASIDE over direct HTTP. When the sidecar
   (app/modules/sidecar.js, PR #122) lands, this module should prefer
   the sidecar path so the Atelier in a browser tab can reach a
   SEASIDE instance on another origin without CORS issues.
   ===================================================================== */

(function (root) {
  "use strict";

  const trim = (u) =>> String(u || "").trim().replace(/\/+$/, "");
  const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  /** Decode a base64 PNG into a Blob. */
  function b64ToBlob(b64, type = "image/png") {
    const bin = atob(String(b64).replace(/^data:[^,]+,/, ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return new Blob([out], { type });
  }

  class SeasideBridge {
    constructor(baseURL, opts = {}) {
      this.base = trim(baseURL);
      this.token = opts.token || "";
      this.timeout = opts.timeout || 120;
    }

    headers(init = {}) {
      const h = { Accept: "application/json", "Content-Type": "application/json" };
      if (this.token) h.Authorization = /^Bearer /i.test(this.token) ? this.token : `Bearer ${this.token}`;
      return { ...h, ...init };
    }

    async request(path, opts = {}) {
      const url = `${this.base}${path}`;
      const signal = opts.signal;
      const body = opts.body !== undefined ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body)) : undefined;
      const headers = this.headers(opts.headers);
      const controller = signal ? undefined : new AbortController();
      const t = controller ? setTimeout(() => controller.abort(), (opts.timeout || this.timeout) * 1000) : null;
      try {
        const res = await fetch(url, {
          method: opts.method || (body ? "POST" : "GET"),
          headers,
          body,
          signal: signal || controller?.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`SEASIDE ${path} answered ${res.status}: ${text.slice(0, 300) || res.statusText}`);
        }
        if (opts.raw) return res;
        const text = await res.text();
        return text ? JSON.parse(text) : null;
      } finally {
        if (t) clearTimeout(t);
      }
    }

    /** GET /api/ — the full route table. */
    async routes() {
      return this.request("/api/");
    }

    /** GET /api/desk — shared desk state, including media engines. */
    async desk() {
      return this.request("/api/desk");
    }

    /** GET /api/mac — last seen Mac address and ports. */
    async mac() {
      return this.request("/api/mac");
    }

    /** GET /api/mac/dt-models — Draw Things models reported by the Mac. */
    async dtModels() {
      return this.request("/api/mac/dt-models");
    }

    /** Find the first enabled image engine of a given kind, or any enabled image engine. */
    imageEngine(deskState, kind) {
      const engines = deskState?.media?.engines?.images || [];
      return engines.find((e) => e.enabled && (!kind || e.kind === kind));
    }

    /** Find the first enabled song engine of a given kind, or any enabled song engine. */
    songEngine(deskState, kind) {
      const engines = deskState?.media?.engines?.songs || [];
      return engines.find((e) => e.enabled && (!kind || e.kind === kind));
    }

    /** Relay a request through SEASIDE to any URL. */
    async relay({ url, method = "POST", headers = {}, body, timeout = 600 }) {
      return this.request("/api/relay", {
        method: "POST",
        body: { url, method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, timeout },
        timeout,
        raw: true,
      });
    }

    /** Make pictures via SEASIDE's relay to an a1111 / Draw Things engine.
     *  If `opts.engine` is given, it is used directly; otherwise the desk is read. */
    async makePictures(ask, opts = {}) {
      let engine = opts.engine;
      if (!engine) {
        const deskState = await this.desk();
        engine = this.imageEngine(deskState, opts.kind || "a1111");
      }
      if (!engine) throw new Error("No enabled a1111 image engine in SEASIDE. Add one in Settings → Engines.");

      const seed = ask.seed ?? Math.floor(Math.random() * 2 ** 31);
      const count = Math.max(1, Math.min(4, ask.count || 1));
      const payload = {
        ...(engine.model ? { sd_model_checkpoint: engine.model } : {}),
        prompt: ask.prompt,
        negative_prompt: ask.negative || "",
        width: ask.width || 512,
        height: ask.height || 512,
        steps: engine.steps || 20,
        seed,
        batch_size: count,
        n_iter: 1,
      };

      const res = await this.relay({
        url: `${trim(engine.url)}/sdapi/v1/txt2img`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        timeout: opts.timeout || 600,
      });

      const text = await res.text();
      const statusHeader = res.headers.get("X-Relay-Status");
      const relayStatus = statusHeader ? parseInt(statusHeader, 10) : res.status;
      if (relayStatus !== 200) {
        throw new Error(`Engine answered ${relayStatus}: ${text.slice(0, 300)}`);
      }
      const j = JSON.parse(text);
      if (!j.images?.length) throw new Error("Engine gave back no pictures.");
      return j.images.map((b) => b64ToBlob(b));
    }

    /** Start a song generation via SEASIDE's fetch-song endpoint (server-held).
     *  If `opts.engine` is given, it is used directly; otherwise the desk is read. */
    async makeSong(ask, opts = {}) {
      let engine = opts.engine;
      if (!engine) {
        const deskState = await this.desk();
        engine = this.songEngine(deskState, opts.kind);
      }
      if (!engine) throw new Error("No enabled song engine in SEASIDE. Add one in Settings → Engines.");

      const seed = ask.seed ?? Math.floor(Math.random() * 2 ** 31);
      const body = {
        url: `${trim(engine.url)}/v1/audio/music-generations`,
        headers: { "Content-Type": "application/json" },
        body: {
          model: engine.model,
          prompt: ask.style,
          lyrics: ask.lyrics,
          duration_seconds: ask.seconds || 30,
          seed,
          title: ask.title,
          async: true,
        },
        title: ask.title,
        making: `${ask.style} — ${ask.title}`,
      };

      const started = await this.request("/api/music/fetch-song", {
        method: "POST",
        body,
        timeout: opts.timeout || 120,
      });
      return { id: started.id, engine, poll: () => this.request(`/api/music/fetch-song/${started.id}`) };
    }
  }

  // Expose both as a class and as a ready-made tool factory.
  root.SeasideBridge = SeasideBridge;
  root.makeSeasideBridge = (baseURL, opts) => new SeasideBridge(baseURL, opts);
})(typeof globalThis !== "undefined" ? globalThis : window);
