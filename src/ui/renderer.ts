/**
 * The settings window. A plain browser script: it must not import or export anything at run time.
 * Everything shown is set with textContent; everything it does goes through `window.clipApi`.
 */
(() => {
  type View = import("../ipc/contract").AppView;
  type Api = import("../ipc/contract").ClipApi;
  type Patch = import("../ipc/contract").SettingsPatch;
  type Result = import("../ipc/contract").Result;
  type Choice = import("../ipc/contract").Choice;

  const api = (window as unknown as { clipApi: Api }).clipApi;
  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const input = (id: string) => $<HTMLInputElement>(id);
  const select = (id: string) => $<HTMLSelectElement>(id);
  const button = (id: string) => $<HTMLButtonElement>(id);

  let view: View | null = null;
  let shownForm = "";
  let capturing = false;

  function showError(message: string | undefined): void {
    $("error").textContent = message ?? "";
    $("error").hidden = !message;
  }

  async function request(work: () => Promise<Result>): Promise<void> {
    try {
      const result = await work();
      showError(result.ok ? undefined : result.error);
    } catch (e) {
      showError((e as Error).message);
    }
    // Controls must show what is saved, not what was refused.
    shownForm = "";
    render(await api.getView());
  }

  function items(id: string, rows: { text: string; level?: string }[]): void {
    $(id).replaceChildren(...rows.map((row) => {
      const li = document.createElement("li");
      li.textContent = row.text;
      if (row.level) li.dataset.level = row.level;
      return li;
    }));
  }

  function options(id: string, choices: Choice[], selected: string): void {
    select(id).replaceChildren(...choices.map((c) => new Option(c.label, c.value)));
    select(id).value = selected;
  }

  function renderForm(v: View): void {
    const s = v.settings;
    const key = JSON.stringify([v.ready, s, v.monitors, v.selectedMonitor, v.microphones, v.selectedMicrophone, v.encoders, v.clipsFolder]);
    if (key === shownForm) return;
    shownForm = key;
    select("resolution").value = s.resolution;
    select("fps").value = String(s.fps);
    input("clipSeconds").value = String(s.clipSeconds);
    input("bitrate").value = String(s.bitrateKbps / 1000);
    options("encoder", v.encoders, s.encoder);
    options("monitor", v.monitors, v.selectedMonitor);
    options("microphone", v.microphones, v.selectedMicrophone);
    input("audioOffsetMs").value = String(s.audioOffsetMs);
    for (const id of ["systemAudio", "saveSound", "notification", "startWithWindows", "recordOnLaunch"] as const) {
      input(id).checked = s[id];
    }
    $("folder").textContent = v.clipsFolder;
    for (const element of Array.from($<HTMLFormElement>("settings").elements)) {
      (element as HTMLInputElement).disabled = !v.ready;
    }
  }

  function render(v: View): void {
    view = v;
    const { status } = v;
    const names = {
      stopped: "Not recording", starting: "Starting", recording: "Recording", restarting: "Restarting capture",
      paused: "Paused", failed: "Recording failed",
    };
    $("state").textContent = names[status.state];
    $("state").dataset.state = status.state;
    const buffered = `${status.bufferedSeconds.toFixed(0)} s buffered of ${v.settings.clipSeconds} s`;
    $("detail").textContent = status.detail ? `${buffered}. ${status.detail}` : buffered;
    button("toggle").textContent = status.wanted && status.state !== "failed" ? "Stop recording"
      : status.state === "failed" ? "Retry recording" : "Start recording";
    button("save").disabled = status.segments === 0;
    items("warnings", v.warnings.map((text) => ({ text })));
    items("notices", v.notices.map((n) => ({ text: `${n.time}  ${n.text}`, level: n.level })));
    $("estimate").textContent = `A full clip is about ${v.estimateMb.toFixed(0)} MB; the temporary buffer uses about the same.`;
    $("output").textContent = `Output: ${v.output}`;
    $("logFile").textContent = v.logFile;
    if (!capturing) $("hotkey").textContent = v.settings.hotkey;
    renderForm(v);
    if (v.ready) document.body.dataset.ready = "true";
  }

  const change = (patch: Patch) => void request(() => api.updateSettings(patch));
  const onChange = (id: string, patch: (element: HTMLInputElement) => Patch) =>
    $(id).addEventListener("change", () => change(patch(input(id))));

  onChange("resolution", (e) => ({ resolution: e.value as Patch["resolution"] }));
  onChange("fps", (e) => ({ fps: Number(e.value) as 30 | 60 }));
  onChange("clipSeconds", (e) => ({ clipSeconds: Number(e.value) }));
  onChange("bitrate", (e) => ({ bitrateKbps: Math.round(Number(e.value) * 1000) }));
  onChange("encoder", (e) => ({ encoder: e.value as Patch["encoder"] }));
  onChange("monitor", (e) => ({ monitor: e.value }));
  onChange("microphone", (e) => ({ microphone: e.value }));
  onChange("audioOffsetMs", (e) => ({ audioOffsetMs: Number(e.value) }));
  for (const id of ["systemAudio", "saveSound", "notification", "startWithWindows", "recordOnLaunch"] as const) {
    onChange(id, (e) => ({ [id]: e.checked }) as Patch);
  }

  $("settings").addEventListener("submit", (e) => e.preventDefault());
  $("toggle").addEventListener("click", () => void request(() =>
    view && view.status.wanted && view.status.state !== "failed" ? api.stopRecording() : api.startRecording()));
  $("save").addEventListener("click", () => void request(() => api.saveClip()));
  $("chooseFolder").addEventListener("click", () => void request(() => api.chooseFolder()));
  $("openFolder").addEventListener("click", () => void request(() => api.openFolder()));
  $("openLog").addEventListener("click", () => void request(() => api.openLog()));
  $("refresh").addEventListener("click", () => void request(() => api.refreshDevices()));

  async function endCapture(): Promise<void> {
    capturing = false;
    await api.captureHotkey(false);
    render(await api.getView());
  }

  $("changeHotkey").addEventListener("click", async () => {
    if (capturing) return void endCapture();
    capturing = true;
    $("hotkey").textContent = "press the new combination (Esc cancels)";
    button("changeHotkey").blur();
    await api.captureHotkey(true);
  });

  function key(event: KeyboardEvent): void {
    if (!capturing) return;
    event.preventDefault();
    if (/^(Control|Alt|Shift|Meta|OS)(Left|Right)?$/.test(event.code)) return;
    if (event.code === "Escape") return void endCapture();
    capturing = false;
    const press = { code: event.code, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey };
    void request(async () => {
      try {
        return await api.setHotkey(press);
      } finally {
        await api.captureHotkey(false);
      }
    });
  }
  // Windows only reports PrintScreen when it is released.
  window.addEventListener("keydown", (e) => (e.code === "PrintScreen" ? undefined : key(e)), true);
  window.addEventListener("keyup", (e) => {
    if (e.code === "PrintScreen") key(e);
    else if (capturing) e.preventDefault();
  }, true);
  window.addEventListener("blur", () => {
    if (capturing) void endCapture();
  });

  api.onView(render);
  void api.getView().then(render);
})();
