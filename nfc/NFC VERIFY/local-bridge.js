/*
 * Smart PWD ID — NFC kiosk, browser-only bridge.
 * =============================================
 *
 * This file lets the kiosk run as a plain website on Ubuntu: no Python, no
 * server, no terminal. It replaces everything `server.py` does, inside the
 * browser:
 *
 *   server.py did                     this file does
 *   ------------------------------    ------------------------------------
 *   pyserial -> ESP32 at 115200       Web Serial API
 *   SQLite pwd_id.db                  IndexedDB
 *   Supabase (service_role key)       Supabase public RPC (anon key)
 *   HTTP /api/* endpoints             a fetch() shim answering the same URLs
 *
 * The page in index.html is unchanged in how it talks to the API. It still
 * calls /api/state, /api/card, /api/people and so on; those calls are simply
 * answered locally instead of over the network.
 *
 * Two USERS OF THIS FOLDER:
 *
 *   1. Opened from GitHub Pages over https -> local mode, always. This is the
 *      Raspberry Pi kiosk.
 *   2. Opened from http://127.0.0.1:8000 with server.py running -> the shim
 *      steps aside completely and server.py answers, exactly as before.
 *
 * That second point matters: this file must not break the existing Windows
 * workflow. The shim only takes over when there is no server to talk to.
 */

(() => {
  "use strict";

  /* ------------------------------------------------------------------ config */

  const SUPABASE_URL = "https://fvyinioymlegzfhrahbt.supabase.co";
  const SUPABASE_ANON_KEY = "sb_publishable_dKUs94y6AVkpr3LobPq1eQ_48Oeu-i7";

  const BAUD = 115200;
  const DB_NAME = "spwd-kiosk";
  const DB_VERSION = 1;

  /* ------------------------------------------------------- mode detection */

  // A page served over https cannot reach a local http server, and the hosted
  // kiosk is always https, so local mode is certain there. Over http we assume
  // server.py is present and only take over if a probe proves otherwise.
  const IS_SECURE = window.isSecureContext === true;
  const IS_HTTPS = location.protocol === "https:";
  let localMode = IS_HTTPS;
  let probed = IS_HTTPS;

  const hasWebSerial = "serial" in navigator;

  /* --------------------------------------------------------------- state */

  const state = {
    serial: {
      connected: false,
      port: "",
      message: IS_HTTPS
        ? "Browser mode — press Connect reader to pair the ESP32."
        : ""
    },
    last: null,
    enroll: null // { id, name, expires, qrToken }
  };

  let seq = 0;
  let session = null; // { access_token, email } — only needed for enrolment

  /* ------------------------------------------------------------ IndexedDB */

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("links")) {
          db.createObjectStore("links", { keyPath: "uid" });
        }
        if (!db.objectStoreNames.contains("log")) {
          const log = db.createObjectStore("log", { keyPath: "id", autoIncrement: true });
          log.createIndex("scanned_at", "scanned_at");
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }

  async function store(name, mode, work) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode);
      const request = work(tx.objectStore(name));
      tx.oncomplete = () => resolve(request ? request.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  const getLink = uid => store("links", "readonly", s => s.get(uid));
  const putLink = row => store("links", "readwrite", s => s.put(row));
  const delLink = uid => store("links", "readwrite", s => s.delete(uid));
  const allLinks = () => store("links", "readonly", s => s.getAll());

  function addLog(entry) {
    return store("log", "readwrite", s => s.add(entry));
  }

  async function readLog(limit) {
    const rows = await store("log", "readonly", s => s.getAll());
    return (rows || []).sort((a, b) => b.id - a.id).slice(0, limit || 100);
  }

  function clearLog() {
    return store("log", "readwrite", s => s.clear());
  }

  /* ---------------------------------------------------------------- helpers */

  // Matches server.py's norm(): uppercase, alphanumeric only.
  const norm = value => String(value == null ? "" : value).toUpperCase().replace(/[^A-Z0-9]/g, "");

  const nameOf = p => [p.first_name, p.last_name].filter(Boolean).join(" ").trim() || "Unnamed";

  // server.py's exp_str(): the leading YYYY-MM-DD of valid_until.
  const expStr = v => (v ? String(v).slice(0, 10) : "");

  function statusOf(row) {
    if (!row) return "unknown";
    if (String(row.application_status || "").trim() !== "Approved") return "unknown";
    const exp = expStr(row.valid_until);
    const today = new Date().toISOString().slice(0, 10);
    return exp && exp < today ? "expired" : "valid";
  }

  /* ------------------------------------------------------------- Supabase */

  async function rpcVerify(idNumber, method, token) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/verify_public_pwd_id`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${session ? session.access_token : SUPABASE_ANON_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ p_pwd_id: idNumber, p_method: method, p_token: token || null })
    });
    if (!response.ok) throw new Error(`Supabase ${response.status}`);
    return response.json();
  }

  /**
   * Turns an RPC reply into the same object shape server.py's card_data_for()
   * returns, so index.html needs no changes to render it.
   */
  function toCardData(uid, person, reply) {
    const account = (reply && reply.account) || {};
    const card = (reply && reply.card) || {};
    const name = [account.firstName, account.lastName].filter(Boolean).join(" ").trim() || person.name || "Unnamed";

    let status = "valid";
    if (!reply || !reply.ok) status = reply && /disabled by the cardholder/i.test(reply.message || "") ? "disabled" : "unknown";
    else if (isExpired(account.validUntil)) status = "expired";

    return {
      uid,
      name,
      idNumber: account.idNumber || person.idNumber || "",
      status,
      // The page runs fmtCardDay() over this, which parses "Aug 12, 2031".
      expires: account.validUntil || person.expires || "",
      birthdate: card.birthdate || "",
      disabilityType: card.disabilityType || "",
      sex: card.sex || "",
      bloodType: card.bloodType || "",
      emergencyName: card.emergencyName || "",
      emergencyContact: card.emergencyContact || "",
      address: card.address || "",
      signatureUrl: card.signatureUrl || "",
      bgFront: card.bgFront || "",
      photoUrl: card.photoUrl || "",
      // The RPC exposes a single issue date; server.py used reviewedAt.
      reviewedAt: card.dateIssued || "",
      submittedAt: "",
      message: (reply && reply.message) || ""
    };
  }

  function isExpired(humanDate) {
    if (!humanDate) return false;
    const when = new Date(humanDate);
    return !Number.isNaN(when.getTime()) && when.getTime() < Date.now();
  }

  /* ----------------------------------------------------------- Web Serial */

  let serialPort = null;
  let serialBuffer = "";
  let reader = null;

  async function attachPort(port) {
    serialPort = port;
    try {
      await port.open({ baudRate: BAUD });
    } catch (error) {
      // Already open from a previous session on this page load is fine.
      if (!/already open/i.test(String(error && error.message))) throw error;
    }
    state.serial.connected = true;
    state.serial.port = "Web Serial";
    state.serial.message = "Connected to the ESP32 over USB.";
    readLoop(port);
  }

  async function readLoop(port) {
    const decoder = new TextDecoderStream();
    port.readable.pipeTo(decoder.writable).catch(() => undefined);
    reader = decoder.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        serialBuffer += value;
        const lines = serialBuffer.split("\n");
        serialBuffer = lines.pop();
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          if (line.startsWith("SCAN:")) handleScan(line.slice(5));
          else if (line.startsWith("ERROR:")) state.serial.message = line.slice(6).trim();
        }
      }
    } catch (error) {
      state.serial.message = "Lost the reader: " + (error && error.message ? error.message : error);
    } finally {
      state.serial.connected = false;
      reader = null;
    }
  }

  async function connectReader() {
    if (!hasWebSerial) {
      state.serial.message = "This browser cannot read USB devices. Use Chromium or Chrome over https.";
      state.serial.connected = false;
      return;
    }
    try {
      // getPorts() returns ports already granted to this origin, which is what
      // lets an installed kiosk reconnect by itself after a reboot.
      const granted = await navigator.serial.getPorts();
      const port = granted && granted.length ? granted[0] : await navigator.serial.requestPort();
      await attachPort(port);
    } catch (error) {
      // A cancelled picker is a normal outcome, not an error worth shouting about.
      if (!/no port selected|user cancelled/i.test(String(error && error.message))) {
        state.serial.message = "Could not open the reader: " + (error && error.message ? error.message : error);
      }
    }
  }

  if (hasWebSerial && navigator.serial.addEventListener) {
    navigator.serial.addEventListener("disconnect", () => {
      state.serial.connected = false;
      state.serial.message = "Reader unplugged. Reconnect the ESP32 and press Connect reader.";
    });
  }

  /* ----------------------------------------------------------- scan logic */

  async function handleScan(rawUid) {
    const uid = norm(rawUid);
    if (!uid) return;

    // An armed enrolment consumes the next tap, exactly like server.py.
    if (state.enroll) {
      const pending = state.enroll;
      state.enroll = null;
      await putLink({
        uid,
        id: pending.id,
        name: pending.name,
        idNumber: pending.idNumber || "",
        expires: pending.expires || "",
        qrToken: pending.qrToken || "",
        linkedAt: new Date().toISOString()
      });
      // Best effort: mirror the link onto the profile so the Python kiosk and
      // the admin console agree. Harmless if RLS refuses it.
      await mirrorNfcUid(pending.id, uid);
      seq += 1;
      state.last = { seq, uid, status: "enrolled", name: pending.name, idNumber: pending.idNumber || "" };
      await addLog({ uid, name: pending.name, result: "enrolled", scanned_at: new Date().toISOString() });
      return;
    }

    const link = await getLink(uid);
    if (!link) {
      seq += 1;
      state.last = { seq, uid, status: "unknown", name: "" };
      await addLog({ uid, name: "—", result: "unknown", scanned_at: new Date().toISOString() });
      return;
    }

    let data;
    try {
      const reply = await rpcVerify(link.idNumber, "NFC", link.qrToken);
      data = toCardData(uid, link, reply);
    } catch (error) {
      // A network problem is NOT an invalid ID. Say so rather than accuse the
      // cardholder of holding a fake card.
      seq += 1;
      state.last = {
        seq,
        uid,
        status: "unknown",
        name: link.name,
        idNumber: link.idNumber,
        message: "Could not reach the verification service. Check the network."
      };
      await addLog({ uid, name: link.name, result: "network", scanned_at: new Date().toISOString() });
      return;
    }

    seq += 1;
    state.last = Object.assign({ seq, uid }, data);
    await addLog({ uid, name: data.name, result: data.status, scanned_at: new Date().toISOString() });
  }

  async function mirrorNfcUid(personId, uid) {
    if (!session) return;
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(personId)}`, {
        method: "PATCH",
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal"
        },
        body: JSON.stringify({ nfc_uid: uid })
      });
    } catch (error) {
      /* Best effort only — the local link is the source of truth here. */
    }
  }

  /* --------------------------------------------------------- admin sign-in */

  function signInDialog() {
    return new Promise(resolve => {
      const wrap = document.createElement("div");
      wrap.setAttribute("role", "dialog");
      wrap.setAttribute("aria-modal", "true");
      wrap.setAttribute("aria-label", "Administrator sign in");
      wrap.style.cssText =
        "position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;" +
        "background:rgba(7,26,51,.72);padding:24px;font-family:inherit";

      const box = document.createElement("form");
      box.style.cssText =
        "background:#fff;color:#14243a;border-radius:16px;padding:28px;max-width:400px;width:100%;" +
        "box-shadow:0 30px 80px rgba(0,0,0,.45);display:grid;gap:14px";

      box.innerHTML =
        '<h2 style="margin:0;font-size:20px">Administrator sign in</h2>' +
        '<p style="margin:0;color:#68788d;font-size:14px">Listing PWD ID holders and linking NFC cards needs an ' +
        'administrator account. Verification by tapping a card does not.</p>';

      const email = document.createElement("input");
      email.type = "email";
      email.required = true;
      email.placeholder = "Email address";
      email.autocomplete = "username";
      email.style.cssText = "padding:12px;border:1px solid #dce5ef;border-radius:10px;font-size:16px";

      const password = document.createElement("input");
      password.type = "password";
      password.required = true;
      password.placeholder = "Password";
      password.autocomplete = "current-password";
      password.style.cssText = email.style.cssText;

      const note = document.createElement("p");
      note.style.cssText = "margin:0;color:#b42318;font-size:13px;min-height:18px";

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;gap:10px;justify-content:flex-end";

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      cancel.style.cssText = "padding:11px 18px;border-radius:999px;border:1px solid #dce5ef;background:#fff;cursor:pointer;font:inherit";

      const submit = document.createElement("button");
      submit.type = "submit";
      submit.textContent = "Sign in";
      submit.style.cssText = "padding:11px 20px;border-radius:999px;border:0;background:#1769df;color:#fff;cursor:pointer;font:inherit;font-weight:700";

      actions.append(cancel, submit);
      box.append(email, password, note, actions);
      wrap.appendChild(box);
      document.body.appendChild(wrap);
      email.focus();

      const close = value => {
        wrap.remove();
        resolve(value);
      };

      cancel.onclick = () => close(null);
      wrap.onclick = event => { if (event.target === wrap) close(null); };
      box.onsubmit = async event => {
        event.preventDefault();
        submit.disabled = true;
        submit.textContent = "Signing in…";
        try {
          const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
            method: "POST",
            headers: { apikey: SUPABASE_ANON_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({ email: email.value.trim(), password: password.value })
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error_description || data.msg || "Sign in failed.");
          session = { access_token: data.access_token, email: email.value.trim() };
          close(session);
        } catch (error) {
          note.textContent = error.message;
          submit.disabled = false;
          submit.textContent = "Sign in";
        }
      };
    });
  }

  async function ensureSession() {
    return session || (await signInDialog());
  }

  async function fetchPeople() {
    const share = await ensureSession();
    if (!share) return { error: "Administrator sign in is required to list PWD ID holders." };
    const query =
      "?select=id,first_name,last_name,id_number,valid_until,application_status,nfc_uid" +
      "&application_status=eq.Approved&order=last_name.asc";
    const response = await fetch(`${SUPABASE_URL}/rest/v1/profiles${query}`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${share.access_token}` }
    });
    if (!response.ok) return { error: `Could not read the registry (${response.status}).` };
    const rows = await response.json();
    const links = await allLinks();
    const linked = new Set((links || []).map(r => String(r.id)));
    return rows.map(row => ({
      id: row.id,
      name: nameOf(row),
      idNumber: row.id_number || "",
      linked: linked.has(String(row.id)) || Boolean(row.nfc_uid)
    }));
  }

  async function fetchPerson(personId) {
    const share = await ensureSession();
    if (!share) return null;
    const query = `?select=id,first_name,last_name,id_number,valid_until,qr_token&id=eq.${encodeURIComponent(personId)}&limit=1`;
    const response = await fetch(`${SUPABASE_URL}/rest/v1/profiles${query}`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${share.access_token}` }
    });
    if (!response.ok) return null;
    const rows = await response.json();
    return rows && rows[0] ? rows[0] : null;
  }

  /* ------------------------------------------------------------ API shim */

  async function handleApi(url, method, body) {
    const parsed = new URL(url, location.href);
    const path = parsed.pathname;
    const json = value => new Response(JSON.stringify(value), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });

    if (path === "/api/state") {
      return json({
        serial: state.serial,
        last: state.last,
        enrolling: Boolean(state.enroll),
        enrollName: state.enroll ? state.enroll.name : ""
      });
    }

    if (path === "/api/card") {
      const uid = norm(parsed.searchParams.get("uid"));
      if (!uid) return json({ error: "Card UID is required." });
      const link = await getLink(uid);
      if (!link) return json({ error: "No PWD ID holder is linked to this card." });
      try {
        const reply = await rpcVerify(link.idNumber, "NFC", link.qrToken);
        return json(toCardData(uid, link, reply));
      } catch (error) {
        return json({ error: "Could not load this card's application details." });
      }
    }

    if (path === "/api/cards") {
      const links = (await allLinks()) || [];
      return json(links.map(row => ({
        id: row.id,
        uid: row.uid,
        name: row.name,
        id_type: "NFC",
        idNumber: row.idNumber || "",
        expires: row.expires || "",
        status: "valid"
      })));
    }

    if (path === "/api/people") return json(await fetchPeople());

    if (path === "/api/log") return json(await readLog(100));

    if (path === "/api/log/clear") {
      await clearLog();
      return json({ ok: true });
    }

    if (path === "/api/enroll") {
      const personId = String((body && body.personId) || "").trim();
      if (!personId) return json({ error: "Choose a PWD ID holder first." });
      const person = await fetchPerson(personId);
      if (!person) return json({ error: "That person is no longer in the registry." });
      state.enroll = {
        id: person.id,
        name: nameOf(person),
        idNumber: person.id_number || "",
        expires: expStr(person.valid_until),
        qrToken: person.qr_token || ""
      };
      return json({ ok: true, name: state.enroll.name });
    }

    if (path === "/api/enroll/cancel") {
      state.enroll = null;
      return json({ ok: true });
    }

    if (path === "/api/connect") {
      await connectReader();
      return json({ ok: true, serial: state.serial });
    }

    if (path.startsWith("/api/cards/") && method === "DELETE") {
      const id = decodeURIComponent(path.slice("/api/cards/".length));
      const links = (await allLinks()) || [];
      const row = links.find(r => String(r.id) === id);
      if (row) await delLink(row.uid);
      // Best effort: clear the mirror on the profile too.
      if (session || (await ensureSession())) {
        try {
          await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(id)}`, {
            method: "PATCH",
            headers: {
              apikey: SUPABASE_ANON_KEY,
              Authorization: `Bearer ${session.access_token}`,
              "Content-Type": "application/json",
              Prefer: "return=minimal"
            },
            body: JSON.stringify({ nfc_uid: null })
          });
        } catch (error) { /* best effort */ }
      }
      return json({ ok: true });
    }

    return json({ error: "not found" });
  }

  /* -------------------------------------------------------- install the shim */

  const nativeFetch = window.fetch.bind(window);

  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();

    const isApi = /(^|\/)api\//.test(String(url).replace(location.origin, ""));

    if (localMode && isApi) {
      let body = null;
      if (init && init.body) {
        try { body = JSON.parse(init.body); } catch (error) { body = null; }
      }
      return handleApi(url, method, body).catch(error =>
        new Response(JSON.stringify({ error: String(error && error.message || error) }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        })
      );
    }

    return nativeFetch(input, init);
  };

  // Over http, find out whether server.py is actually there. If it is, the shim
  // stays out of the way and the existing Python workflow is untouched.
  if (!probed) {
    nativeFetch("/api/state", { cache: "no-store" })
      .then(response => {
        if (!response.ok) throw new Error("no server");
        probed = true;
      })
      .catch(() => {
        localMode = true;
        probed = true;
        state.serial.message = "Browser mode — press Connect reader to pair the ESP32.";
      });
  }

  /* ------------------------------------------------------------- PWA glue */

  // Chromium fires this when the page qualifies as an installable app. It can
  // arrive before DOMContentLoaded, so capture it at the top level and reveal
  // the button once the markup exists.
  let installEvent = null;

  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    installEvent = event;
    const button = document.getElementById("install-app");
    if (button) button.hidden = false;
  });

  window.addEventListener("appinstalled", () => {
    installEvent = null;
    const button = document.getElementById("install-app");
    if (button) button.hidden = true;
  });

  window.addEventListener("DOMContentLoaded", () => {
    if (installEvent) {
      const button = document.getElementById("install-app");
      if (button) button.hidden = false;
    }
    const install = document.getElementById("install-app");
    if (install) {
      install.addEventListener("click", async () => {
        if (!installEvent) return;
        installEvent.prompt();
        await installEvent.userChoice;
        installEvent = null;
        install.hidden = true;
      });
    }

    if (!localMode) return;

    // The page's Connect button is bound to the HTTP API. In local mode that
    // endpoint is the shim above; here we additionally give it a real click
    // gesture, which Web Serial requires before it may ask for a port.
    const button = document.getElementById("connect");
    if (button) {
      button.addEventListener("click", event => {
        if (hasWebSerial) {
          event.preventDefault();
          event.stopImmediatePropagation();
          connectReader();
        }
      }, true);
    }
  });

  if ("serviceWorker" in navigator && IS_SECURE) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => undefined);
    });
  }

  window.__spwdLocalMode = () => localMode;
})();
