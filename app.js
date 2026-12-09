(() => {
  "use strict";

  const WORKER_BASE = "https://proud-brook-b962.freepark707.workers.dev";
  const STORAGE_CODE_KEY = "orca_nb_invite_code_v1";
  const DB_NAME = "orca_ai_notebook_db_v1";
  const DB_VERSION = 1;

  const TEMPLATES = {
    meeting: { name: "회의록", icon: "📋", desc: "핵심 안건 · 결정사항 · 할 일" },
    bilingual: { name: "한·베 회의록", icon: "🌏", desc: "한국어 + 하노이 표준 베트남어" },
    ko_en: { name: "한·영 회의록", icon: "🌐", desc: "한국어 + 비즈니스 영어(English)" },
    trilingual: { name: "한·베·영 3개국어", icon: "🗣️", desc: "한국어 · 베트남어 · 영어 동시 요약" },
    idea: { name: "아이디어·메모", icon: "💡", desc: "핵심 인사이트 · 실행 계획" },
    study: { name: "학습·강의 노트", icon: "📚", desc: "핵심 개념 · 용어 · 퀴즈 5문항" },
  };

  const $ = (id) => document.getElementById(id);

  let state = {
    inviteCode: "",
    notebooks: [], // saved notebooks only
    active: null,  // either a saved notebook or a fresh unsaved blank draft
    centerTab: "summary",
    mobPane: "sources",
  };

  let activeAudioObjectUrl = null;
  let idb = null;

  // Recorder state
  let mediaRecorder = null;
  let mediaStream = null;
  let audioCtx = null;
  let analyser = null;
  let recChunks = [];
  let recStartTs = 0;
  let recElapsedMs = 0;
  let recPaused = false;
  let recTimerId = null;
  let meterRaf = null;

  function nowStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function uid() {
    return `nb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function makeBlankDraft(template = "meeting") {
    return {
      id: uid(),
      title: "새 노트북",
      template,
      summary_md: "",
      sources: [],
      messages: [],
      is_saved: false,
      updated_at: nowStr(),
    };
  }

  function showToast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(t._tmr);
    t._tmr = setTimeout(() => t.classList.add("hidden"), 2800);
  }

  function setBusy(on, text = "AI가 처리 중입니다...") {
    $("busyText").textContent = text;
    $("busyBar").classList.toggle("hidden", !on);
  }

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function fmtInline(s) {
    let h = escHtml(s);
    h = h.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    h = h.replace(/`(.+?)`/g, "<code>$1</code>");
    h = h.replace(/\[(\d{1,2}:\d{2})\]/g, '<button type="button" class="ts-link" data-ts="$1">[$1]</button>');
    return h;
  }

  function renderMarkdown(md) {
    if (!md || !md.trim()) {
      return `<div style="height:100%;display:grid;place-items:center;color:#94a3b8;font-size:0.9rem;text-align:center;padding:24px">녹음을 마치면 정리된 내용이 여기에 표시됩니다.</div>`;
    }
    const lines = md.split(/\r?\n/);
    const out = [];
    let inUl = false;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i].trimEnd();
      if (ln.startsWith("|") && i + 1 < lines.length && lines[i + 1].trim().startsWith("|---")) {
        if (inUl) { out.push("</ul>"); inUl = false; }
        const headers = ln.replace(/^\||\|$/g, "").split("|").map((x) => x.trim());
        out.push("<table><thead><tr>" + headers.map((h) => `<th>${fmtInline(h)}</th>`).join("") + "</tr></thead><tbody>");
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          const cols = lines[i].trim().replace(/^\||\|$/g, "").split("|").map((x) => x.trim());
          out.push("<tr>" + cols.map((c) => `<td>${fmtInline(c)}</td>`).join("") + "</tr>");
          i++;
        }
        i--;
        out.push("</tbody></table>");
        continue;
      }
      if (!ln.trim()) {
        if (inUl) { out.push("</ul>"); inUl = false; }
        continue;
      }
      if (ln.startsWith("- ") || ln.startsWith("* ")) {
        if (!inUl) { out.push("<ul>"); inUl = true; }
        out.push(`<li>${fmtInline(ln.slice(2).trim())}</li>`);
      } else {
        if (inUl) { out.push("</ul>"); inUl = false; }
        if (ln.startsWith("# ")) out.push(`<h1>${fmtInline(ln.slice(2).trim())}</h1>`);
        else if (ln.startsWith("## ")) out.push(`<h2>${fmtInline(ln.slice(3).trim())}</h2>`);
        else if (ln.startsWith("### ")) out.push(`<h3>${fmtInline(ln.slice(4).trim())}</h3>`);
        else if (ln.startsWith("---")) out.push("<hr/>");
        else out.push(`<p>${fmtInline(ln)}</p>`);
      }
    }
    if (inUl) out.push("</ul>");
    return out.join("\n");
  }

  function parseTsToSeconds(ts) {
    const parts = String(ts || "0:0").split(":").map((x) => parseInt(x, 10) || 0);
    return parts.length === 2 ? parts[0] * 60 + parts[1] : 0;
  }

  // ---------------- IndexedDB Local Private Storage ----------------
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("notebooks")) {
          db.createObjectStore("notebooks", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("audios")) {
          db.createObjectStore("audios", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbGetAll(store) {
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(store, "readonly");
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function idbGet(store, key) {
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(store, "readonly");
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(store, val) {
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(store, "readwrite");
      tx.objectStore(store).put(val);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbDelete(store, key) {
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(store, "readwrite");
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function refreshSavedNotebooks() {
    const all = await idbGetAll("notebooks");
    state.notebooks = all
      .filter((n) => n && n.is_saved)
      .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  }

  async function persistIfSaved() {
    if (!state.active || !state.active.is_saved) return;
    state.active.updated_at = nowStr();
    // Strip temporary in-memory audioBlob before saving notebook JSON (audioBlob lives in audios store)
    const copy = {
      ...state.active,
      sources: (state.active.sources || []).map(({ audioBlob, ...rest }) => rest),
    };
    await idbPut("notebooks", copy);
    for (const s of state.active.sources || []) {
      if (s.audioBlob && s.audioKey) {
        await idbPut("audios", { id: s.audioKey, blob: s.audioBlob });
      }
    }
    await refreshSavedNotebooks();
  }

  // ---------------- Worker API Calls ----------------
  async function workerAuth(code) {
    const r = await fetch(`${WORKER_BASE}/notebook/auth`, {
      method: "POST",
      headers: { "X-Notebook-Code": code },
    });
    if (r.status === 404) {
      throw new Error("WORKER_NOT_UPDATED");
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) {
      throw new Error(data.error || "초대코드가 올바르지 않습니다.");
    }
    return data;
  }

  async function workerJson(path, payload) {
    const r = await fetch(`${WORKER_BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Notebook-Code": state.inviteCode,
      },
      body: JSON.stringify(payload),
    });
    if (r.status === 401) {
      lockApp("초대코드가 만료되었거나 변경되었습니다. 다시 입력해 주세요.");
      throw new Error("초대코드 인증이 필요합니다.");
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `요청 실패 (${r.status})`);
    return data;
  }

  async function workerStt(blob, filename, language) {
    const fd = new FormData();
    fd.append("file", blob, filename);
    if (language && language !== "auto") {
      fd.append("language", language);
    }
    const r = await fetch(`${WORKER_BASE}/notebook/stt`, {
      method: "POST",
      headers: { "X-Notebook-Code": state.inviteCode },
      body: fd,
    });
    if (r.status === 401) {
      lockApp("초대코드가 만료되었거나 변경되었습니다. 다시 입력해 주세요.");
      throw new Error("초대코드 인증이 필요합니다.");
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `음성 인식 실패 (${r.status})`);
    return data;
  }

  function buildSourcesText(nb) {
    return (nb.sources || [])
      .map((s) => `### ${s.title}\n${s.transcript || ""}`)
      .join("\n\n")
      .trim();
  }

  // ---------------- Auth Gate ----------------
  function showAuthError(msg, isWarn = false) {
    const box = $("authError");
    box.textContent = msg;
    box.classList.toggle("warn", isWarn);
    box.classList.remove("hidden");
  }

  function lockApp(reason = "") {
    localStorage.removeItem(STORAGE_CODE_KEY);
    state.inviteCode = "";
    $("mainApp").classList.add("hidden");
    $("authGate").classList.remove("hidden");
    $("authCodeInput").value = "";
    if (reason) showAuthError(reason, false);
    else $("authError").classList.add("hidden");
    setTimeout(() => $("authCodeInput").focus(), 60);
  }

  async function unlockWithCode(code, silent = false) {
    const trimmed = String(code || "").trim();
    if (!trimmed) return;
    const btn = $("btnAuthSubmit");
    btn.disabled = true;
    btn.textContent = "확인 중...";
    $("authError").classList.add("hidden");
    try {
      await workerAuth(trimmed);
      state.inviteCode = trimmed;
      localStorage.setItem(STORAGE_CODE_KEY, trimmed);
      $("authGate").classList.add("hidden");
      $("mainApp").classList.remove("hidden");
      await initWorkspace();
      if (!silent) showToast("🔓 입장 완료! 바로 녹음을 시작하세요.");
    } catch (err) {
      if (err.message === "WORKER_NOT_UPDATED") {
        showAuthError(
          "관리자 안내: Cloudflare Worker에 새 코드가 아직 반영되지 않았습니다. Cloudflare 대시보드에 업데이트 코드를 붙여넣고 Deploy한 뒤 다시 눌러주세요.",
          true
        );
      } else {
        if (silent) {
          localStorage.removeItem(STORAGE_CODE_KEY);
        } else {
          showAuthError(err.message || "초대코드가 올바르지 않습니다.", false);
        }
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "입장하기";
    }
  }

  async function initWorkspace() {
    if (!idb) idb = await openDb();
    await refreshSavedNotebooks();
    // Always start on a clean blank page on open/reload (unsaved drafts never linger!)
    state.active = makeBlankDraft("meeting");
    renderAll();
  }

  // ---------------- UI Rendering ----------------
  function switchCenterTab(tab) {
    state.centerTab = tab;
    document.querySelectorAll(".c-tab").forEach((b) => b.classList.toggle("active", b.dataset.ctab === tab));
    $("viewSummary").classList.toggle("active", tab === "summary");
    $("viewTranscript").classList.toggle("active", tab === "transcript");
    $("viewChat").classList.toggle("active", tab === "chat");
  }

  function switchMobilePane(mpane) {
    state.mobPane = mpane;
    $("workspace").dataset.mobPane = mpane;
    document.querySelectorAll(".mob-tab").forEach((b) => b.classList.toggle("active", b.dataset.mpane === mpane));
    if (mpane === "summary" || mpane === "transcript" || mpane === "chat") {
      switchCenterTab(mpane);
    }
  }

  async function bindAudioPlayer(nb) {
    const firstAudio = (nb.sources || []).find((s) => s.kind === "audio" && (s.audioBlob || s.audioKey));
    if (!firstAudio) {
      $("audioPlayerWrap").classList.add("hidden");
      return;
    }
    let blob = firstAudio.audioBlob || null;
    if (!blob && firstAudio.audioKey && idb) {
      const rec = await idbGet("audios", firstAudio.audioKey).catch(() => null);
      if (rec && rec.blob) {
        blob = rec.blob;
        firstAudio.audioBlob = blob;
      }
    }
    if (!blob) {
      $("audioPlayerWrap").classList.add("hidden");
      return;
    }
    $("audioPlayerWrap").classList.remove("hidden");
    $("audioPlayerTitle").textContent = `🎧 ${firstAudio.title}`;
    if ($("audioPlayer").dataset.audioKey !== firstAudio.audioKey) {
      if (activeAudioObjectUrl) URL.revokeObjectURL(activeAudioObjectUrl);
      activeAudioObjectUrl = URL.createObjectURL(blob);
      $("audioPlayer").src = activeAudioObjectUrl;
      $("audioPlayer").dataset.audioKey = firstAudio.audioKey;
    }
  }

  function renderAll() {
    const nb = state.active;
    if (!nb) return;

    $("nbTitleInput").value = nb.title || "새 노트북";
    const sources = nb.sources || [];
    $("nbMetaText").textContent = `Cloudflare AI · 소스 ${sources.length}개 · ${nb.updated_at}`;
    $("shareUrlBox").textContent = window.location.origin + window.location.pathname;

    // Notebook selector (active blank draft + saved notebooks)
    const sel = $("nbSelect");
    const listForSelect = [...(state.notebooks || [])];
    if (!listForSelect.some((n) => n.id === nb.id)) {
      listForSelect.unshift(nb);
    }
    sel.innerHTML = listForSelect
      .map((n) => {
        const prefix = n.is_saved ? "💾 " : "";
        const cnt = (n.sources || []).length;
        return `<option value="${escHtml(n.id)}" ${n.id === nb.id ? "selected" : ""}>${prefix}${escHtml(n.title)} (${cnt})</option>`;
      })
      .join("");

    // Save button state
    const saveBtn = $("btnSaveNotebook");
    saveBtn.textContent = nb.is_saved ? "✅ 저장됨" : "💾 저장";
    saveBtn.classList.toggle("saved", Boolean(nb.is_saved));

    // Sources list
    $("sourceCount").textContent = String(sources.length);
    const kindIcon = { audio: "🎙️", docx: "📘", text: "📝" };
    $("sourcesList").innerHTML = sources.length
      ? sources
          .map(
            (s) => `
          <div class="src-item" data-src-id="${escHtml(s.id)}">
            <div class="src-left">
              <span class="src-ic">${kindIcon[s.kind] || "📄"}</span>
              <div class="src-meta">
                <span class="src-title">${escHtml(s.title)}</span>
                <span class="src-sub">${escHtml(s.created_at)}${s.duration_sec ? ` · ${Math.floor(s.duration_sec / 60)}분 ${s.duration_sec % 60}초` : ""}</span>
              </div>
            </div>
            <button type="button" class="src-del" data-del-src="${escHtml(s.id)}" title="삭제">✕</button>
          </div>`
          )
          .join("")
      : `<p style="font-size:0.8rem;color:#6b7684;text-align:center;margin-top:16px">위에서 녹음을 시작하거나<br/>오디오·Word·메모를 추가하세요.</p>`;

    // Summary View
    const tplObj = TEMPLATES[nb.template] || TEMPLATES.meeting;
    $("activeTplBadge").textContent = `${tplObj.icon} ${tplObj.name}`;
    $("summaryRender").innerHTML = renderMarkdown(nb.summary_md);
    $("summaryTextarea").value = nb.summary_md || "";

    // Transcript View & Audio Player
    bindAudioPlayer(nb);
    $("transcriptList").innerHTML = sources.length
      ? sources
          .map((s) => {
            const segs = s.segments || [];
            const inner = segs.length
              ? segs
                  .map(
                    (seg) => `
                  <div class="tr-seg">
                    <button type="button" class="ts-link" data-ts="${escHtml(seg.t)}">[${escHtml(seg.t)}]</button>
                    <span>${escHtml(seg.text)}</span>
                  </div>`
                  )
                  .join("")
              : `<div class="tr-plain">${escHtml(s.transcript)}</div>`;
            return `
              <div class="tr-source-box">
                <div class="tr-source-head">
                  <span>${kindIcon[s.kind] || "📄"} ${escHtml(s.title)}</span>
                  <span style="color:#6b7684;font-weight:600;font-size:0.74rem">${escHtml(s.created_at)}</span>
                </div>
                ${inner}
              </div>`;
          })
          .join("")
      : `<p style="color:#6b7684;font-size:0.86rem">아직 등록된 녹음이나 문서가 없습니다.</p>`;

    // Chat Stream
    const msgs = nb.messages || [];
    $("chatStream").innerHTML = msgs.length
      ? msgs
          .map(
            (m) =>
              `<div class="msg ${m.role}">${m.role === "assistant" ? renderMarkdown(m.content) : escHtml(m.content)}</div>`
          )
          .join("")
      : `<div class="msg assistant">안녕하세요! 녹음이나 문서를 추가한 뒤 궁금한 점을 물어보시면, <b>자료 속 근거와 타임스탬프</b>를 찾아 정확히 답해 드릴게요.</div>`;
    $("chatStream").scrollTop = $("chatStream").scrollHeight;

    // Templates Grid
    $("templateGrid").innerHTML = Object.entries(TEMPLATES)
      .map(
        ([key, t]) => `
        <button type="button" class="tpl-card${nb.template === key ? " active" : ""}" data-tpl="${key}">
          <span class="tpl-ic">${t.icon}</span>
          <div><strong>${t.name}</strong><small>${t.desc}</small></div>
        </button>`
      )
      .join("");
  }

  // ---------------- Live Microphone Recorder ----------------
  function pickMime() {
    const cands = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
    for (const m of cands) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
  }

  function formatSec(sec) {
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  async function startRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $("inputAudioFile").click();
      return;
    }
    // Starting a 2nd recording automatically opens a fresh blank page so recording #1 never mixes into #2
    if (state.active && (state.active.sources || []).length > 0) {
      state.active = makeBlankDraft(state.active.template || "meeting");
      renderAll();
    }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 48000,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const mime = pickMime();
      // 64kbps mono Opus/AAC = crisp speech quality & ~50 min fits inside 24MB!
      const recOpts = mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : { audioBitsPerSecond: 64000 };
      mediaRecorder = new MediaRecorder(mediaStream, recOpts);
      recChunks = [];
      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recChunks.push(e.data);
      };
      mediaRecorder.onstop = handleRecordingStopped;
      mediaRecorder.start(500);

      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = audioCtx.createMediaStreamSource(mediaStream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tickMeter = () => {
        if (!analyser) return;
        analyser.getByteTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128));
        $("recMeterFill").style.width = `${Math.min(100, peak * 2.2)}%`;
        meterRaf = requestAnimationFrame(tickMeter);
      };
      tickMeter();

      recStartTs = Date.now();
      recElapsedMs = 0;
      recPaused = false;
      $("recorderCard").classList.add("recording");
      $("recStatus").textContent = "● 녹음 중...";
      $("btnRecStart").classList.add("hidden");
      $("btnRecStop").classList.remove("hidden");
      $("globalRecBar").classList.remove("hidden");
      $("grbStatus").textContent = "녹음 중";
      $("btnRecPause").textContent = "⏸ 일시정지";
      recTimerId = setInterval(() => {
        if (recPaused) return;
        const sec = Math.floor((recElapsedMs + (Date.now() - recStartTs)) / 1000);
        const f = formatSec(sec);
        $("recTimer").textContent = f;
        $("grbTimer").textContent = f;
      }, 250);
    } catch (_err) {
      showToast("마이크 권한을 허용하거나 '🎧 오디오'를 사용해 주세요.");
    }
  }

  function togglePauseRecording() {
    if (!mediaRecorder || mediaRecorder.state === "inactive") return;
    if (!recPaused && mediaRecorder.state === "recording") {
      mediaRecorder.pause();
      recElapsedMs += Date.now() - recStartTs;
      recPaused = true;
      $("recStatus").textContent = "⏸ 일시정지됨";
      $("grbStatus").textContent = "일시정지됨";
      $("btnRecPause").textContent = "▶ 이어 녹음";
    } else if (recPaused && mediaRecorder.state === "paused") {
      mediaRecorder.resume();
      recStartTs = Date.now();
      recPaused = false;
      $("recStatus").textContent = "● 녹음 중...";
      $("grbStatus").textContent = "녹음 중";
      $("btnRecPause").textContent = "⏸ 일시정지";
    }
  }

  function stopRecording() {
    if (!recPaused && recStartTs) {
      recElapsedMs += Date.now() - recStartTs;
    }
    recPaused = false;
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    }
    clearInterval(recTimerId);
    cancelAnimationFrame(meterRaf);
    analyser = null;
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    $("recorderCard").classList.remove("recording");
    $("recStatus").textContent = "음성 녹음 준비";
    $("recMeterFill").style.width = "0%";
    $("btnRecStart").classList.remove("hidden");
    $("btnRecStop").classList.add("hidden");
    $("globalRecBar").classList.add("hidden");
  }

  async function handleRecordingStopped() {
    const dur = Math.max(1, Math.round(recElapsedMs / 1000));
    $("recTimer").textContent = "00:00";
    $("grbTimer").textContent = "00:00";
    const mime = (mediaRecorder && mediaRecorder.mimeType) || "audio/webm";
    const ext = mime.includes("mp4") ? ".m4a" : ".webm";
    const blob = new Blob(recChunks, { type: mime });
    await processAudioBlob(blob, `녹음_${nowStr().slice(5).replace(/[: ]/g, "")}${ext}`, dur);
  }

  async function processAudioBlob(blob, filename, durationSec = 0) {
    if (!state.active) return;
    const lang = $("recLangSelect") ? $("recLangSelect").value : "ko";
    setBusy(true, "1/2 음성 받아쓰기(Whisper) 진행 중...");
    try {
      const stt = await workerStt(blob, filename, lang);
      const audioKey = `aud_${uid()}`;
      const src = {
        id: `src_${uid()}`,
        kind: "audio",
        title: filename,
        created_at: nowStr(),
        duration_sec: stt.duration_sec || durationSec,
        transcript: stt.text || "",
        segments: stt.segments || [],
        audioKey,
        audioBlob: blob,
      };
      state.active.sources.push(src);
      state.active.updated_at = nowStr();
      if (state.active.title === "새 노트북") {
        state.active.title = `녹음 노트 (${nowStr().slice(5)})`;
      }
      renderAll();

      setBusy(true, "2/2 AI가 깔끔하게 요약 정리하는 중...");
      const sum = await workerJson("/notebook/summarize", {
        title: state.active.title,
        template: state.active.template,
        sources_text: buildSourcesText(state.active),
      });
      state.active.summary_md = sum.summary_md || "";
      state.active.updated_at = nowStr();
      await persistIfSaved();
      renderAll();
      switchMobilePane("summary");
      switchCenterTab("summary");
      showToast("✨ 녹음 받아쓰기 & AI 요약 완료!");
    } catch (err) {
      showToast(err.message || "음성 처리 중 오류가 발생했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function runSummarize(templateKey) {
    if (!state.active) return;
    const sourcesText = buildSourcesText(state.active);
    if (!sourcesText) {
      showToast("먼저 녹음이나 메모/문서를 추가해 주세요.");
      return;
    }
    state.active.template = templateKey;
    renderAll();
    setBusy(true, "AI가 선택한 템플릿으로 정리하는 중...");
    try {
      const sum = await workerJson("/notebook/summarize", {
        title: state.active.title,
        template: templateKey,
        sources_text: sourcesText,
      });
      state.active.summary_md = sum.summary_md || "";
      state.active.updated_at = nowStr();
      await persistIfSaved();
      renderAll();
      switchMobilePane("summary");
      switchCenterTab("summary");
      showToast("✨ AI 요약 정리 완료!");
    } catch (err) {
      showToast(err.message || "요약 실패");
    } finally {
      setBusy(false);
    }
  }

  // ---------------- Document Export (DOCX / A4 PDF / MD) ----------------
  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function exportDocument(fmt) {
    const nb = state.active;
    if (!nb) return;
    const inc = $("chkIncludeTranscript").checked;
    const safeTitle = (nb.title || "orca_note").replace(/[\\/:*?"<>|]/g, "_");

    if (fmt === "docx") {
      const blob = window.OrcaDocx.buildDocxBlob({
        title: nb.title,
        updatedAt: nb.updated_at,
        summaryMd: nb.summary_md,
        sources: nb.sources,
        includeTranscript: inc,
      });
      triggerDownload(blob, `${safeTitle}.docx`);
      showToast("📘 Word (.docx) 문서를 다운로드했습니다");
      return;
    }

    if (fmt === "md") {
      let md = `# ${nb.title}\n\n> 작성일시: ${nb.updated_at}\n\n${nb.summary_md || ""}\n`;
      if (inc && (nb.sources || []).length) {
        md += `\n---\n\n## 부록 · 원본 녹음 및 참고 자료\n\n`;
        for (const s of nb.sources) {
          md += `### ${s.title} (${s.created_at})\n\n${s.transcript || ""}\n\n`;
        }
      }
      triggerDownload(new Blob([md], { type: "text/markdown;charset=utf-8" }), `${safeTitle}.md`);
      showToast("📝 Markdown (.md) 문서를 다운로드했습니다");
      return;
    }

    if (fmt === "pdf") {
      let html = `<h1>${escHtml(nb.title)}</h1><div class="print-meta">작성일시: ${escHtml(nb.updated_at)} · Orca AI 노트북</div>`;
      html += renderMarkdown(nb.summary_md);
      if (inc && (nb.sources || []).length) {
        html += `<h2>부록 · 원본 녹음 및 참고 자료</h2>`;
        for (const s of nb.sources) {
          html += `<h3>${escHtml(s.title)} (${escHtml(s.created_at)})</h3><pre style="white-space:pre-wrap;font-family:inherit;font-size:9.5pt;line-height:1.55">${escHtml(s.transcript || "")}</pre>`;
        }
      }
      $("printSheet").innerHTML = html;
      setTimeout(() => window.print(), 80);
    }
  }

  // ---------------- Event Bindings ----------------
  $("authForm").addEventListener("submit", (e) => {
    e.preventDefault();
    unlockWithCode($("authCodeInput").value, false);
  });

  $("btnRecStart").addEventListener("click", startRecording);
  $("btnRecStop").addEventListener("click", stopRecording);
  $("btnGlobalRecStop").addEventListener("click", stopRecording);
  $("btnRecPause").addEventListener("click", togglePauseRecording);

  $("inputAudioFile").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    if (state.active && (state.active.sources || []).length > 0 && !state.active.is_saved) {
      state.active = makeBlankDraft(state.active.template || "meeting");
    }
    await processAudioBlob(f, f.name, 0);
  });

  $("inputDocFile").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f || !state.active) return;
    setBusy(true, "문서 내용 읽는 중...");
    try {
      let text = "";
      if (f.name.toLowerCase().endsWith(".docx")) {
        const ab = await f.arrayBuffer();
        text = await window.OrcaDocx.extractDocxText(ab);
      } else {
        text = await f.text();
      }
      text = String(text || "").trim();
      if (!text) throw new Error("문서에서 텍스트를 추출하지 못했습니다.");
      state.active.sources.push({
        id: `src_${uid()}`,
        kind: f.name.toLowerCase().endsWith(".docx") ? "docx" : "text",
        title: f.name,
        created_at: nowStr(),
        duration_sec: 0,
        transcript: text,
        segments: [],
      });
      state.active.updated_at = nowStr();
      await persistIfSaved();
      renderAll();
      showToast(`'${f.name}' 소스를 추가했습니다`);
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(false);
    }
  });

  $("nbSelect").addEventListener("change", async (e) => {
    const targetId = e.target.value;
    const found = state.notebooks.find((n) => n.id === targetId);
    if (found) {
      state.active = JSON.parse(JSON.stringify(found));
      renderAll();
    }
  });

  $("btnNewNb").addEventListener("click", () => {
    state.active = makeBlankDraft("meeting");
    renderAll();
    showToast("새 빈 노트북을 열었습니다");
  });

  $("btnDelNb").addEventListener("click", async () => {
    if (!state.active) return;
    if (!confirm(`'${state.active.title}' 노트북을 삭제할까요?`)) return;
    if (state.active.is_saved) {
      for (const s of state.active.sources || []) {
        if (s.audioKey) await idbDelete("audios", s.audioKey).catch(() => {});
      }
      await idbDelete("notebooks", state.active.id);
      await refreshSavedNotebooks();
    }
    state.active = makeBlankDraft("meeting");
    renderAll();
    showToast("노트북을 삭제했습니다");
  });

  $("nbTitleInput").addEventListener("change", async (e) => {
    if (!state.active) return;
    state.active.title = e.target.value.trim() || "새 노트북";
    await persistIfSaved();
    renderAll();
  });

  document.querySelectorAll(".c-tab").forEach((b) => b.addEventListener("click", () => switchCenterTab(b.dataset.ctab)));
  document.querySelectorAll(".mob-tab").forEach((b) => b.addEventListener("click", () => switchMobilePane(b.dataset.mpane)));

  $("sourcesList").addEventListener("click", async (e) => {
    const delBtn = e.target.closest("[data-del-src]");
    if (delBtn) {
      e.stopPropagation();
      const sid = delBtn.dataset.delSrc;
      const target = (state.active.sources || []).find((s) => s.id === sid);
      if (target && target.audioKey && state.active.is_saved) {
        await idbDelete("audios", target.audioKey).catch(() => {});
      }
      state.active.sources = (state.active.sources || []).filter((s) => s.id !== sid);
      await persistIfSaved();
      renderAll();
      showToast("소스를 삭제했습니다");
      return;
    }
    if (e.target.closest(".src-item")) {
      switchMobilePane("transcript");
      switchCenterTab("transcript");
    }
  });

  document.addEventListener("click", (e) => {
    const tsBtn = e.target.closest(".ts-link");
    if (!tsBtn) return;
    const player = $("audioPlayer");
    if (player && player.src) {
      switchMobilePane("transcript");
      switchCenterTab("transcript");
      player.currentTime = parseTsToSeconds(tsBtn.dataset.ts);
      player.play().catch(() => {});
    }
  });

  $("btnReSummarize").addEventListener("click", () => runSummarize(state.active ? state.active.template : "meeting"));
  $("templateGrid").addEventListener("click", (e) => {
    const card = e.target.closest("[data-tpl]");
    if (card) runSummarize(card.dataset.tpl);
  });

  // Save & Clear Summary
  $("btnSaveNotebook").addEventListener("click", async () => {
    if (!state.active) return;
    if (state.active.is_saved) {
      state.active.is_saved = false;
      await idbDelete("notebooks", state.active.id);
      await refreshSavedNotebooks();
      renderAll();
      showToast("저장을 해제했습니다");
    } else {
      state.active.is_saved = true;
      await persistIfSaved();
      renderAll();
      showToast("💾 내 기기 보관함에 저장했습니다 (새로고침해도 유지됩니다)");
    }
  });

  $("btnClearSummary").addEventListener("click", async () => {
    if (!state.active) return;
    state.active.summary_md = "";
    if (!state.active.is_saved) {
      state.active.sources = [];
      state.active.messages = [];
      state.active.title = "새 노트북";
    } else {
      await persistIfSaved();
    }
    $("summaryEditorWrap").classList.add("hidden");
    $("summaryRender").classList.remove("hidden");
    renderAll();
    showToast("🗑 요약 노트를 깨끗하게 비웠습니다");
  });

  $("btnCopySummary").addEventListener("click", async () => {
    if (!state.active) return;
    await navigator.clipboard.writeText(state.active.summary_md || "");
    showToast("요약 노트를 클립보드에 복사했습니다");
  });

  $("btnEditSummary").addEventListener("click", () => {
    $("summaryRender").classList.add("hidden");
    $("summaryEditorWrap").classList.remove("hidden");
  });
  $("btnCancelEdit").addEventListener("click", () => {
    $("summaryEditorWrap").classList.add("hidden");
    $("summaryRender").classList.remove("hidden");
  });
  $("btnSaveEdit").addEventListener("click", async () => {
    if (!state.active) return;
    state.active.summary_md = $("summaryTextarea").value;
    await persistIfSaved();
    $("summaryEditorWrap").classList.add("hidden");
    $("summaryRender").classList.remove("hidden");
    renderAll();
    showToast("수정 내용을 반영했습니다");
  });

  // Chat
  async function sendChat(question) {
    if (!state.active || !question.trim()) return;
    const sourcesText = buildSourcesText(state.active);
    if (!sourcesText) {
      showToast("먼저 녹음이나 메모/문서를 추가해 주세요.");
      return;
    }
    $("chatInput").value = "";
    state.active.messages.push({ role: "user", content: question.trim() });
    renderAll();
    setBusy(true, "AI가 녹음·문서에서 근거를 찾는 중...");
    try {
      const res = await workerJson("/notebook/chat", {
        sources_text: sourcesText,
        history: state.active.messages.slice(-7, -1),
        question: question.trim(),
      });
      state.active.messages.push({ role: "assistant", content: res.answer || "" });
      await persistIfSaved();
      renderAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      setBusy(false);
    }
  }

  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    sendChat($("chatInput").value);
  });
  document.querySelectorAll(".sug-chip").forEach((b) => b.addEventListener("click", () => sendChat(b.dataset.q)));

  document.querySelectorAll(".export-btn").forEach((b) => {
    b.addEventListener("click", () => exportDocument(b.dataset.fmt));
  });

  // Modals
  $("btnOpenSettings").addEventListener("click", () => $("settingsModal").classList.remove("hidden"));
  $("btnCloseSettings").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
  $("btnCloseSettings2").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
  $("btnLogoutLock").addEventListener("click", () => {
    $("settingsModal").classList.add("hidden");
    lockApp("");
  });

  $("btnOpenTextModal").addEventListener("click", () => $("textModal").classList.remove("hidden"));
  $("btnCloseTextModal").addEventListener("click", () => $("textModal").classList.add("hidden"));
  $("btnSaveMemo").addEventListener("click", async () => {
    if (!state.active) return;
    const body = $("inputMemoBody").value.trim();
    if (!body) {
      showToast("내용을 입력해 주세요.");
      return;
    }
    state.active.sources.push({
      id: `src_${uid()}`,
      kind: "text",
      title: $("inputMemoTitle").value.trim() || "텍스트 메모",
      created_at: nowStr(),
      duration_sec: 0,
      transcript: body,
      segments: [],
    });
    state.active.updated_at = nowStr();
    await persistIfSaved();
    $("inputMemoTitle").value = "";
    $("inputMemoBody").value = "";
    $("textModal").classList.add("hidden");
    renderAll();
    showToast("메모 소스가 추가되었습니다");
  });

  $("btnShareHint").addEventListener("click", () => $("shareModal").classList.remove("hidden"));
  $("btnCloseShareModal").addEventListener("click", () => $("shareModal").classList.add("hidden"));
  $("btnCopyShareUrl").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("shareUrlBox").textContent);
    showToast("📋 접속 주소를 복사했습니다!");
  });

  // Boot: auto-verify saved invite code if present
  const savedCode = localStorage.getItem(STORAGE_CODE_KEY);
  if (savedCode) {
    unlockWithCode(savedCode, true);
  } else {
    setTimeout(() => $("authCodeInput").focus(), 60);
  }
})();
