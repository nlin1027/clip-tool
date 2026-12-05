/**
 * The clip library and the tabs. A plain browser script like renderer.ts: no run-time imports.
 * Names are shown with textContent; clips are referred to by id only.
 */
(() => {
  type Api = import("../ipc/contract").ClipApi;
  type Item = import("../ipc/contract").ClipItem;
  type Reply = import("../ipc/contract").RenameReply;

  const api = (window as unknown as { clipApi: Api }).clipApi;
  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const search = $<HTMLInputElement>("search");
  const video = $<HTMLVideoElement>("video");
  const grid = $("grid");
  const gridEnd = $("gridEnd");

  /** Cards are added this many at a time as the end of the grid comes near. */
  const PAGE_SIZE = 60;
  const MAX_VISIBLE = 200;

  interface Card {
    root: HTMLElement;
    picture: HTMLImageElement;
    placeholder: HTMLElement;
    duration: HTMLElement;
    name: HTMLElement;
    input: HTMLInputElement;
    meta: HTMLElement;
    rename: HTMLButtonElement;
    cancel: HTMLButtonElement;
    error: HTMLElement;
    editing: boolean;
    busy: boolean;
  }

  let clips: Item[] = [];
  let total = 0;
  let problem: string | null = null;
  let limit = PAGE_SIZE;
  let request = 0;
  let onLibraryTab = true;
  let playing: string | null = null;
  const cards = new Map<string, Card>();
  const visible = new Set<string>();
  let loadTimer: number | undefined;
  let wantTimer: number | undefined;

  function message(id: string, text: string | undefined): void {
    $(id).textContent = text ?? "";
    $(id).hidden = !text;
  }

  const find = (id: string): Item | undefined => clips.find((c) => c.id === id);

  function formatDuration(seconds: number): string {
    const whole = Math.round(seconds);
    const two = (n: number) => String(n).padStart(2, "0");
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor(whole / 60) % 60;
    return hours ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`;
  }

  function formatSize(bytes: number): string {
    const mb = bytes / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
  }

  /** Tells the main process which visible clips still lack a thumbnail. */
  function scheduleWanted(): void {
    window.clearTimeout(wantTimer);
    wantTimer = window.setTimeout(() => {
      const ids = document.hidden || !onLibraryTab ? []
        : clips.slice(0, limit).filter((c) => c.state !== "ready" && visible.has(c.id)).map((c) => c.id);
      void api.wantThumbnails(ids.slice(0, MAX_VISIBLE));
    }, 100);
  }

  const cardObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const id = (entry.target as HTMLElement).dataset.id!;
      if (entry.isIntersecting) visible.add(id);
      else visible.delete(id);
    }
    scheduleWanted();
  }, { rootMargin: "200px" });

  const endObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting) || limit >= clips.length) return;
    limit += PAGE_SIZE;
    render();
    // Observing again reports the position anew, in case the end is still in view.
    endObserver.unobserve(gridEnd);
    endObserver.observe(gridEnd);
  }, { rootMargin: "600px" });

  function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent: HTMLElement): HTMLElementTagNameMap[K] {
    const made = document.createElement(tag);
    made.className = className;
    parent.append(made);
    return made;
  }

  function button(className: string, text: string, parent: HTMLElement, click: () => void): HTMLButtonElement {
    const made = element("button", className, parent);
    made.type = "button";
    made.textContent = text;
    made.addEventListener("click", click);
    return made;
  }

  function createCard(id: string): Card {
    const root = document.createElement("article");
    root.className = "card";
    root.dataset.id = id;
    const thumb = button("thumb", "", root, () => openPlayer(id));
    thumb.title = "Play";
    const placeholder = element("span", "placeholder", thumb);
    const picture = element("img", "picture", thumb);
    picture.alt = "";
    picture.loading = "lazy";
    picture.addEventListener("error", () => (picture.hidden = true));
    const duration = element("span", "duration", thumb);
    const title = element("div", "title", root);
    const name = element("span", "name", title);
    name.addEventListener("dblclick", () => startRename(id));
    const input = element("input", "edit", title);
    input.type = "text";
    input.maxLength = 400;
    input.spellcheck = false;
    input.setAttribute("aria-label", "New name");
    input.hidden = true;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        void commitRename(id);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        endRename(id);
      }
    });
    const meta = element("div", "meta", root);
    const actions = element("div", "cardActions", root);
    const rename = button("rename", "Rename", actions, () => (cards.get(id)?.editing ? void commitRename(id) : startRename(id)));
    const cancel = button("cancel", "Cancel", actions, () => endRename(id));
    cancel.hidden = true;
    button("reveal", "Show in Explorer", actions, () => void reveal(id));
    button("delete", "Delete", actions, () => void remove(id));
    const error = element("p", "cardError", root);
    error.setAttribute("role", "alert");
    error.hidden = true;
    const card: Card = { root, picture, placeholder, duration, name, input, meta, rename, cancel, error, editing: false, busy: false };
    cards.set(id, card);
    cardObserver.observe(root);
    return card;
  }

  function updateCard(card: Card, item: Item): void {
    card.root.dataset.name = item.name;
    card.root.dataset.state = item.state;
    card.root.dataset.playing = String(playing === item.id);
    card.name.textContent = item.name;
    card.name.title = item.name;
    card.meta.textContent = `${new Date(item.modified).toLocaleString()} · ${formatSize(item.size)}`;
    card.duration.textContent = item.duration === null ? "" : formatDuration(item.duration);
    card.duration.hidden = item.duration === null;
    if (item.thumbnail) {
      if (card.picture.getAttribute("src") !== item.thumbnail) {
        card.picture.hidden = false;
        card.picture.src = item.thumbnail;
      }
    } else {
      card.picture.removeAttribute("src");
      card.picture.hidden = true;
    }
    card.placeholder.textContent = item.thumbnail ? ""
      : item.state === "unreadable" ? "Cannot be read (damaged or still being copied)"
        : item.state === "ready" ? "No picture" : "Loading...";
  }

  function render(): void {
    $("libraryCount").textContent = search.value.trim() ? `${clips.length} of ${total} clips` : `${total} clips`;
    message("libraryProblem", problem ?? (!total ? "No clips in this folder yet." : !clips.length ? "No clip matches the search." : undefined));
    const list = clips.slice(0, limit);
    const kept = new Set(list.map((c) => c.id));
    for (const [id, card] of cards) {
      if (kept.has(id)) continue;
      cardObserver.unobserve(card.root);
      card.root.remove();
      cards.delete(id);
      visible.delete(id);
    }
    list.forEach((item, i) => {
      const card = cards.get(item.id) ?? createCard(item.id);
      updateCard(card, item);
      if (grid.children[i] === card.root) return;
      const focused = document.activeElement === card.input;
      grid.insertBefore(card.root, grid.children[i] ?? null);
      if (focused) card.input.focus();
    });
  }

  async function load(): Promise<void> {
    const mine = ++request;
    const reply = await api.listClips(search.value);
    if (mine !== request) return;
    if (!Array.isArray(reply.clips)) return message("libraryError", (reply as unknown as { error?: string }).error);
    ({ clips, total, problem } = reply);
    render();
    // Gone from the folder (with a search active, absence proves nothing).
    if (playing && !search.value.trim() && !find(playing) && !cards.get(playing)?.busy) closePlayer();
    // A short grid on a large screen may leave its end in view without it ever having moved.
    endObserver.unobserve(gridEnd);
    endObserver.observe(gridEnd);
    scheduleWanted();
    $("libraryPage").dataset.ready = "true";
  }

  function scheduleLoad(): void {
    window.clearTimeout(loadTimer);
    loadTimer = window.setTimeout(() => void load(), 50);
  }

  /** Makes the video element let go of the file. */
  function releaseVideo(): void {
    video.onloadedmetadata = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
  }

  function attach(item: Item, position: number, play: boolean): void {
    message("playerError", undefined);
    $("playerName").textContent = item.name;
    video.onloadedmetadata = () => {
      if (position > 0) video.currentTime = position;
    };
    video.src = item.video;
    if (play) video.play().catch(() => {});
  }

  function markPlaying(): void {
    for (const [id, card] of cards) card.root.dataset.playing = String(playing === id);
  }

  function openPlayer(id: string): void {
    const item = find(id);
    if (!item || cards.get(id)?.busy) return;
    releaseVideo();
    playing = id;
    $("player").hidden = false;
    attach(item, 0, true);
    markPlaying();
  }

  function closePlayer(): void {
    playing = null;
    releaseVideo();
    $("player").hidden = true;
    markPlaying();
  }

  function startRename(id: string): void {
    const card = cards.get(id);
    const item = find(id);
    if (!card || !item || card.editing) return;
    card.editing = true;
    card.input.value = item.name;
    card.input.hidden = false;
    card.name.hidden = true;
    card.rename.textContent = "Save name";
    card.cancel.hidden = false;
    message("libraryError", undefined);
    card.input.focus();
    card.input.select();
  }

  function endRename(id: string): void {
    const card = cards.get(id);
    if (!card || card.busy) return;
    card.editing = false;
    card.input.hidden = true;
    card.name.hidden = false;
    card.rename.textContent = "Rename";
    card.cancel.hidden = true;
    card.error.textContent = "";
    card.error.hidden = true;
  }

  function cardError(id: string, text: string | undefined): void {
    const card = cards.get(id);
    if (!card) return message("libraryError", text);
    card.error.textContent = text ?? "";
    card.error.hidden = !text;
  }

  async function commitRename(id: string): Promise<void> {
    const card = cards.get(id);
    if (!card || !card.editing || card.busy) return;
    card.busy = true;
    card.input.disabled = true;
    cardError(id, undefined);
    const resume = playing === id ? { position: video.currentTime, play: !video.paused } : null;
    if (resume) releaseVideo();
    let reply: Reply;
    try {
      reply = await api.renameClip(id, card.input.value);
    } catch (e) {
      reply = { ok: false, error: (e as Error).message };
    }
    card.busy = false;
    card.input.disabled = false;
    const index = clips.findIndex((c) => c.id === id);
    if (reply.ok && reply.clip && index >= 0) {
      clips[index] = reply.clip;
      endRename(id);
      updateCard(card, reply.clip);
    } else {
      cardError(id, reply.error);
      card.input.focus();
    }
    const item = reply.clip ?? find(id);
    // Unless the user has closed the player or chosen another clip meanwhile.
    if (resume && playing === id && item) attach(item, resume.position, resume.play);
    await load();
  }

  async function reveal(id: string): Promise<void> {
    const reply = await api.revealClip(id);
    cardError(id, reply.ok ? undefined : reply.error);
  }

  async function remove(id: string): Promise<void> {
    const card = cards.get(id);
    if (!card || card.busy) return;
    card.busy = true;
    const resume = playing === id ? { position: video.currentTime, play: !video.paused } : null;
    if (resume) releaseVideo();
    try {
      const reply = await api.deleteClip(id);
      if (reply.deleted) {
        if (playing === id) closePlayer();
      } else {
        const item = find(id);
        if (resume && playing === id && item) attach(item, resume.position, resume.play);
      }
      cardError(id, reply.ok ? undefined : reply.error);
    } catch (e) {
      cardError(id, (e as Error).message);
    } finally {
      card.busy = false;
    }
    await load();
  }

  function showTab(library: boolean): void {
    onLibraryTab = library;
    $("libraryPage").hidden = !library;
    $("settingsPage").hidden = library;
    $("tabLibrary").setAttribute("aria-selected", String(library));
    $("tabSettings").setAttribute("aria-selected", String(!library));
    if (!library) closePlayer();
    scheduleWanted();
  }

  $("tabLibrary").addEventListener("click", () => showTab(true));
  $("tabSettings").addEventListener("click", () => showTab(false));
  $("playerClose").addEventListener("click", closePlayer);
  $("libraryFolder").addEventListener("click", async () => {
    const reply = await api.openFolder();
    message("libraryError", reply.ok ? undefined : reply.error);
  });
  search.addEventListener("input", () => {
    limit = PAGE_SIZE;
    window.clearTimeout(loadTimer);
    loadTimer = window.setTimeout(() => void load(), 150);
  });
  video.addEventListener("error", () => {
    if (playing && video.getAttribute("src")) {
      message("playerError", "This file cannot be played. It may be damaged, still being copied, changed, or in a format the player does not know.");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && playing && !(e.target instanceof HTMLInputElement)) closePlayer();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) video.pause();
    scheduleWanted();
  });

  endObserver.observe(gridEnd);
  api.onLibrary(scheduleLoad);
  api.onClip((item) => {
    const index = clips.findIndex((c) => c.id === item.id);
    if (index < 0) return;
    clips[index] = item;
    const card = cards.get(item.id);
    if (card) updateCard(card, item);
  });
  void load();
})();
