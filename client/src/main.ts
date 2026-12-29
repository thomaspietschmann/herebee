/**
 * App orchestrator: wires crypto -> net -> map/markers -> UI.
 *
 * Room identity comes entirely from the URL fragment secret. If none is present
 * we mint one and put it in the hash, so opening "/" lands you in a fresh room
 * whose link you can share. The path is cosmetic; the hash is the capability.
 */
import { deriveRoomKeys, deriveRoomSeed, generateSecret, type RoomKeys } from "./crypto.js";
import { NetClient } from "./net.js";
import { createCoordinator } from "./coord.js";
import { initMap, setMapTheme } from "./map.js";
import { attachFollowDrag } from "./follow-drag.js";
import { isNeon, type MapTheme } from "../../shared/map-theme.js";
import { LINGER_MS, MSG_TTL_MS, MarkerManager, relTime, type MenuActions } from "./markers.js";
import { identityFromSeed, hueFromIndex } from "./avatar.js";
import { nameFromSeed } from "./names.js";
import { UI, type MapThemePref } from "./ui.js";
import {
  forgetAllRooms,
  forgetRoom,
  recentEnabled,
  recentRooms,
  rememberRoom,
  rememberSeed,
  secretFromLink,
  setRecentEnabled,
} from "./recent-rooms.js";
import { LANG_KEY, applyLangPref, applyStaticI18n, lang, setLangPref, t } from "./i18n.js";
import type { PeerUpdate, Position } from "./types.js";

/** Great-circle distance in metres between two [lng, lat] points. */
function distanceMeters(a: [number, number], b: [number, number]): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

type OwnMsg = { text: string; at: number };
type Incoming = PeerUpdate & { msgAge?: number };

function formatDistance(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

function ensureSecret(): string {
  let secret = location.hash.replace(/^#/, "");
  if (!secret) {
    secret = generateSecret();
    history.replaceState(null, "", `/r/#${secret}`);
  } else if (location.pathname !== "/r/") {
    history.replaceState(null, "", `/r/#${secret}`);
  }
  return secret;
}

const mintToken = () => crypto.getRandomValues(new Uint8Array(9)).reduce((s, b) => s + b.toString(36), "");

function deviceSecret(): string {
  const KEY = "herebee.device";
  for (const store of [() => localStorage, () => sessionStorage]) {
    try {
      let secret = store().getItem(KEY);
      if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
        secret = generateSecret();
        store().setItem(KEY, secret);
      }
      return secret;
    } catch {
      continue;
    }
  }
  return generateSecret();
}

function dropCrossRoomData(): void {
  try {
    localStorage.removeItem("herebee.seed");
    localStorage.removeItem("herebee.shareName");
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && /^herebee\.name\.[^.]+$/.test(k)) localStorage.removeItem(k);
    }
  } catch {
    return;
  }
}

/**
 * Ephemeral per-TAB connection token. sessionStorage is scoped to one tab and
 * survives that tab's reloads, so a reconnecting tab reuses its cid and the relay
 * can drop its own stale socket (see relay.joinRoom). A second tab gets a fresh
 * cid — it's a genuinely separate socket. Never an identity; never leaves as one.
 */
function ownCid(): string {
  const KEY = "herebee.cid";
  try {
    let cid = sessionStorage.getItem(KEY);
    if (!cid) {
      cid = mintToken();
      sessionStorage.setItem(KEY, cid);
    }
    return cid;
  } catch {
    return mintToken();
  }
}

/**
 * Cross-tab bus protocol (BroadcastChannel, one browser only — never the network).
 * The leader tab owns the socket + GPS and mirrors state to follower tabs; the
 * followers render it and send their button intents back.
 */
type PeerSnap = {
  seed: string;
  name?: string;
  lat: number;
  lng: number;
  acc: number | null;
  hdg: number | null;
  spd: number | null;
  at: number;
  msg?: string;
  msgAt?: number;
  msgAge?: number;
};
type Bus =
  | { t: "hello" } // a tab just opened: leader, please send a snapshot
  | { t: "enter" } // a tab entered the room: the browser is now present
  | {
      t: "snapshot";
      peers: PeerSnap[];
      self: Position | null;
      sharing: boolean;
      presence: number;
      connected: boolean;
      ownMsg: OwnMsg | null;
    }
  | { t: "peer"; u: Incoming } // leader -> followers: a peer update (never self)
  | { t: "self"; pos: Position | null } // leader -> followers: our own position
  | { t: "sharing"; on: boolean } // leader -> followers: sharing on/off
  | { t: "presence"; n: number }
  | { t: "status"; connected: boolean }
  | { t: "fatal"; reason: string }
  | { t: "rename"; seed: string } // any tab: a local custom name changed
  | { t: "offline"; seed: string; off: boolean } // leader -> followers: a peer's link dropped/returned
  | { t: "toggle-share" } // follower -> leader: please flip sharing
  | { t: "say"; text: string | null }
  | { t: "own-msg"; msg: OwnMsg | null };

/** A stored map-theme preference; anything unknown (or nothing) means "auto". */
function parseThemePref(v: string | null): MapThemePref {
  return v === "light" || v === "dark" || (v !== null && isNeon(v)) ? v : "auto";
}

async function main(): Promise<void> {
  // Localize the static HUD (title, <html lang>, button labels, aria) up front.
  applyStaticI18n();

  // The map always renders first, so an unusable link never leaves a blank page.
  const THEME_KEY = "herebee.mapTheme";
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  let themePref: MapThemePref = (() => {
    try {
      return parseThemePref(localStorage.getItem(THEME_KEY));
    } catch {
      return "auto";
    }
  })();
  const resolvedTheme = () => (themePref === "auto" ? (darkQuery.matches ? "dark" : "light") : themePref);
  let shownTheme = resolvedTheme();
  const map = initMap(document.getElementById("map")!, shownTheme);
  const markTheme = (theme: MapTheme) => {
    document.documentElement.dataset.mapTheme = theme;
    document.documentElement.toggleAttribute("data-neon", isNeon(theme));
  };
  markTheme(shownTheme);
  const applyTheme = () => {
    const next = resolvedTheme();
    if (next === shownTheme) return;
    shownTheme = next;
    markTheme(next);
    setMapTheme(map, next);
  };
  darkQuery.addEventListener("change", applyTheme);
  window.addEventListener("storage", (e) => {
    if (e.key !== THEME_KEY) return;
    themePref = parseThemePref(e.newValue);
    applyTheme();
  });
  const setThemePref = (pref: MapThemePref) => {
    themePref = pref;
    try {
      if (pref === "auto") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, pref);
    } catch {
      applyTheme();
      return;
    }
    applyTheme();
  };

  // Local, client-only custom names (never sent anywhere). Our own name is kept
  // per room, so a new room never knows what we called ourselves elsewhere.
  let roomId = ""; // set once the room keys are derived, before anything renders
  const nameKey = (s: string) => (s === seed ? `herebee.ownName.${roomId}` : `herebee.name.${roomId}.${s}`);
  const customName = (seed: string): string | null => {
    try {
      return localStorage.getItem(nameKey(seed));
    } catch {
      return null;
    }
  };
  // Names peers chose to share, from their latest update. In memory only: a
  // name is theirs to show while they share, not ours to keep.
  const sharedNames = new Map<string, string>();
  // Our own name for someone always wins over what they call themselves.
  const resolveName = (seed: string) => customName(seed) || sharedNames.get(seed) || nameFromSeed(seed);

  const peerSays = new Map<string, { text: string; at: number; localAt: number }>();
  let ownMsg: OwnMsg | null = null;
  const ownMsgActive = (): OwnMsg | null => (ownMsg && Date.now() - ownMsg.at < MSG_TTL_MS ? ownMsg : null);
  const sayOf = (s: string): { text: string; localAt: number } | null => {
    if (s === seed) {
      const own = ownMsgActive();
      return own ? { text: own.text, localAt: own.at } : null;
    }
    return peerSays.get(s) ?? null;
  };

  const BUBBLES_KEY = "herebee.bubbles";
  let bubblesVisible = (() => {
    try {
      return localStorage.getItem(BUBBLES_KEY) !== "0";
    } catch {
      return true;
    }
  })();
  const applyBubbles = () => {
    document.getElementById("map")!.classList.toggle("bubbles-hidden", !bubblesVisible);
    ui.setBubblesVisible(bubblesVisible);
  };
  const toggleBubbles = () => {
    bubblesVisible = !bubblesVisible;
    try {
      if (bubblesVisible) localStorage.removeItem(BUBBLES_KEY);
      else localStorage.setItem(BUBBLES_KEY, "0");
    } catch {
      applyBubbles();
      return;
    }
    applyBubbles();
  };

  // Whether our own custom name goes out with our position. Off unless the user
  // said yes when naming themselves in this room.
  const shareNameKey = () => `herebee.shareName.${roomId}`;
  const sharesName = (): boolean => {
    try {
      return localStorage.getItem(shareNameKey()) === "1";
    } catch {
      return false;
    }
  };
  const setSharesName = (on: boolean): void => {
    try {
      if (on) localStorage.setItem(shareNameKey(), "1");
      else localStorage.removeItem(shareNameKey());
    } catch {
      /* private mode: the answer just won't persist */
    }
  };

  let seed = "";
  const cid = ownCid();
  const roster = new Map<string, { color: string; name: string }>();
  const rosterName = (s: string) => (s === seed ? `${resolveName(s)} ${t("youSuffix")}` : resolveName(s));
  // Hardcoded palette (avatar.ts HUE_PALETTE) assigned by first-seen order, not
  // a seed hash — so whoever is present concurrently gets maximally distinct
  // colours; it only repeats once more people are present than the palette
  // has entries. Session-local: each browser assigns indices independently.
  const colorIndex = new Map<string, number>();
  const colorIndexFor = (s: string): number => {
    let i = colorIndex.get(s);
    if (i === undefined) {
      i = colorIndex.size;
      colorIndex.set(s, i);
    }
    return i;
  };
  // presence = total participants in the room (a count from the server). Because
  // one browser now holds exactly one socket, this counts people, not tabs.
  // watchers = present but not sharing a location; shown anonymously.
  let presence = 0;
  const refreshRoster = () => {
    // A sharer whose link dropped stays on the map as an offline ghost, but the
    // server's presence count no longer includes it. So split the roster into
    // online vs offline (online first), derive watchers from the ONLINE sharers
    // only, and let the UI spell out "X active · Y offline" — otherwise the
    // headline count and the number of markers/pips disagree.
    const sharers = [...roster.entries()]
      .map(([s, v]) => ({
        seed: s,
        color: v.color,
        name: v.name,
        offline: markers.status(s)?.offline ?? false,
        say: sayOf(s)?.text,
      }))
      .sort((a, b) => Number(a.offline) - Number(b.offline) || a.name.localeCompare(b.name));
    const onlineCount = sharers.filter((x) => !x.offline).length;
    const offlineCount = sharers.length - onlineCount;
    const watchers = Math.max(0, presence - onlineCount);
    ui.setRoster(sharers, watchers, presence, offlineCount);
  };

  let mapLang = lang;
  const relocalize = () => {
    applyStaticI18n();
    ui.relocalize();
    ui.setBubblesVisible(bubblesVisible);
    for (const [s, entry] of roster) {
      entry.name = rosterName(s);
      markers.rename(s, entry.name);
    }
    refreshRoster();
    markers.closeMenu();
    ui.redrawSheet();
    if (mapLang === lang) return;
    mapLang = lang;
    setMapTheme(map, shownTheme);
  };
  window.addEventListener("storage", (e) => {
    if (e.key !== LANG_KEY && e.key !== null) return;
    applyLangPref(e.newValue);
    relocalize();
  });

  const markers = new MarkerManager(
    map,
    (s) => onSelect(s),
    () => ui.menuBounds()
  );
  const fitAll = () => {
    const b = markers.bounds();
    if (b) map.fitBounds(b, { padding: 80, maxZoom: 16, duration: 700 });
  };
  const goTo = (s: string) => {
    const p = markers.positionOf(s);
    if (p) map.easeTo({ center: p, zoom: Math.max(map.getZoom(), 16), duration: 700 });
    markers.raise(s); // bring it above any overlapping bee so it's clickable
  };
  const ui = new UI({
    // The leader owns sharing; a follower just asks it to flip via the bus.
    onToggleShare: () => (coord.isLeader() ? toggleShare() : coord.post({ t: "toggle-share" } satisfies Bus)),
    onFitAll: () => {
      popFollow();
      fitAll();
    },
    onGoTo: (s) => {
      if (followSeed && followSeed !== s) popFollow();
      goTo(s);
    },
    onToggleBubbles: toggleBubbles,
    mapTheme: () => themePref,
    onMapTheme: setThemePref,
    onLanguage: (pref) => {
      setLangPref(pref);
      relocalize();
    },
  });
  applyBubbles();

  // Derive the room keys from the fragment secret. A hand-edited / malformed
  // secret can't decode — show a friendly notice instead of failing silently.
  let keys: RoomKeys;
  let roomSecret = "";
  try {
    const secret = ensureSecret();
    roomSecret = secret;
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error("invalid secret");
    keys = await deriveRoomKeys(secret);
  } catch {
    ui.openInvalidLink();
    return;
  }
  roomId = keys.roomId;
  seed = await deriveRoomSeed(deviceSecret(), roomId);

  const goToRoom = (secret: string) => {
    location.assign(`/r/#${secret}`);
    location.reload();
  };
  const roomTitle = (rid: string, seeds: string[]) => {
    const names = seeds.map((s) => {
      try {
        return localStorage.getItem(`herebee.name.${rid}.${s}`) ?? nameFromSeed(s);
      } catch {
        return nameFromSeed(s);
      }
    });
    return names.length ? names.join(", ") : t("roomsUnnamed");
  };
  ui.bindRooms({
    view: () => ({
      enabled: recentEnabled(),
      current: roomSecret,
      rooms: recentRooms().map((r) => ({
        secret: r.secret,
        title: roomTitle(r.roomId, r.seeds),
        current: r.secret === roomSecret,
      })),
    }),
    onNew: () => goToRoom(generateSecret()),
    onOpen: goToRoom,
    onLink: (text) => {
      const secret = secretFromLink(text);
      if (!secret) return false;
      try {
        const url = new URL(text.trim());
        if (url.origin !== location.origin) {
          location.assign(url.href);
          return true;
        }
      } catch {
        goToRoom(secret);
        return true;
      }
      goToRoom(secret);
      return true;
    },
    onToggle: (on) => {
      setRecentEnabled(on);
      if (on && browserEntered) {
        rememberRoom(roomSecret, roomId);
        for (const s of roster.keys()) if (s !== seed) rememberSeed(roomId, s);
      }
    },
    onForget: forgetRoom,
    onForgetAll: () => forgetAllRooms(roomSecret),
  });
  dropCrossRoomData();
  try {
    localStorage.removeItem("herebee.sharing." + keys.roomId);
  } catch {
    /* private mode */
  }

  // Remember (per room) whether we were sharing, and restore it after a reload.
  const shareKey = "herebee.sharing." + keys.roomId;
  const sayKey = "herebee.say." + keys.roomId;
  const rememberOwnMsg = () => {
    try {
      if (ownMsg) sessionStorage.setItem(sayKey, JSON.stringify(ownMsg));
      else sessionStorage.removeItem(sayKey);
    } catch {
      return;
    }
  };
  const restoreOwnMsg = (): OwnMsg | null => {
    try {
      const raw = JSON.parse(sessionStorage.getItem(sayKey) ?? "null") as OwnMsg | null;
      if (raw && typeof raw.text === "string" && typeof raw.at === "number" && Date.now() - raw.at < MSG_TTL_MS) return raw;
    } catch {
      return null;
    }
    return null;
  };
  const rememberSharing = (on: boolean) => {
    try {
      if (on) sessionStorage.setItem(shareKey, "1");
      else sessionStorage.removeItem(shareKey);
    } catch {
      /* private mode */
    }
  };

  // ---- rendering (runs in EVERY tab) -------------------------------------
  // These paint the map/roster from whatever source: the leader feeds them from
  // the live socket + GPS; followers feed them from the bus. Keeping them source-
  // agnostic is what lets a promoted follower keep rendering seamlessly.
  let centeredOnSelf = false;

  function renderPeer(update: Incoming): void {
    if (update.k === "stop") {
      markers.remove(update.seed); // active stop -> disappear now
      roster.delete(update.seed);
      sharedNames.delete(update.seed);
      peerSays.delete(update.seed);
      if (followSeed === update.seed) setFollow(null);
      refreshRoster();
      return;
    }
    // Every update carries the name or not, so a peer who stops sharing theirs
    // falls back to the generated one with their next position.
    const before = sharedNames.get(update.seed);
    if (update.name) sharedNames.set(update.seed, update.name);
    else sharedNames.delete(update.seed);
    const peer = identityFromSeed(update.seed, rosterName(update.seed), hueFromIndex(colorIndexFor(update.seed)));
    if (before !== update.name) markers.rename(update.seed, peer.name);
    const known = markers.has(update.seed);
    markers.upsert(
      update.seed,
      peer,
      { lat: update.lat, lng: update.lng, acc: update.acc, hdg: update.hdg, spd: update.spd },
      update.at
    );
    applyPeerSay(update, known, peer.name);
    roster.set(update.seed, { color: peer.color, name: rosterName(update.seed) });
    rememberSeed(roomId, update.seed);
    refreshRoster();
    maybeFollow(update.seed);
  }

  function applyPeerSay(update: Extract<PeerUpdate, { k: "loc" }> & { msgAge?: number }, known: boolean, name: string): void {
    const prev = peerSays.get(update.seed);
    const age =
      update.msg && update.msgAt !== undefined
        ? (update.msgAge ?? Math.max(0, update.at - update.msgAt))
        : Infinity;
    if (!update.msg || update.msgAt === undefined || age >= MSG_TTL_MS) {
      if (prev) {
        peerSays.delete(update.seed);
        markers.say(update.seed, null, false);
      }
      return;
    }
    if (prev && update.msgAt < prev.at) return;
    const fresh = !prev || update.msgAt > prev.at;
    if (!fresh && prev.text === update.msg) return;
    peerSays.set(update.seed, { text: update.msg, at: update.msgAt, localAt: Date.now() - age });
    markers.say(update.seed, update.msg, fresh);
    if (!fresh || !known) return;
    ui.announce(t("sayAnnounce", { name, msg: update.msg }));
    if (!bubblesVisible || !markers.isOnScreen(update.seed)) {
      ui.toastAction(`${name}: ${update.msg}`, () => goTo(update.seed));
    }
  }

  function paintOwnSay(pop: boolean): void {
    if (markers.has(seed)) markers.say(seed, ownMsgActive()?.text ?? null, pop);
    const entry = roster.get(seed);
    if (entry) refreshRoster();
  }

  function setOwnMessage(text: string | null): void {
    ownMsg = text ? { text, at: Math.max(Date.now(), (ownMsg?.at ?? 0) + 1) } : null;
    rememberOwnMsg();
    coord.post({ t: "own-msg", msg: ownMsg } satisfies Bus);
    paintOwnSay(true);
    refreshOpenMenu();
    if (coord.isLeader() && lastPos) flushSend();
  }

  function renderSelf(pos: Position | null): void {
    if (!pos) {
      markers.remove(seed);
      roster.delete(seed);
      if (followSeed === seed) setFollow(null);
      refreshRoster();
      return;
    }
    // Own marker label carries the localized "(du)/(you)" suffix (via rosterName)
    // so you can immediately tell which bee is you.
    const self = identityFromSeed(seed, rosterName(seed), hueFromIndex(colorIndexFor(seed)));
    const known = markers.has(seed);
    markers.upsert(seed, self, pos, Date.now(), true);
    if (!known) markers.say(seed, ownMsgActive()?.text ?? null, false);
    roster.set(seed, { color: self.color, name: rosterName(seed) });
    refreshRoster();
    if (!centeredOnSelf) {
      map.easeTo({ center: [pos.lng, pos.lat], zoom: 15, duration: 900 });
      centeredOnSelf = true;
    }
    maybeFollow(seed);
  }

  function onRename(s: string): void {
    ui.openRename(resolveName(s), !!customName(s), (name) => {
      try {
        if (name) localStorage.setItem(nameKey(s), name);
        else localStorage.removeItem(nameKey(s));
      } catch {
        /* private mode: names just won't persist */
      }
      markers.rename(s, rosterName(s));
      const entry = roster.get(s);
      if (entry) {
        entry.name = rosterName(s);
        refreshRoster();
      }
      const announce = () => {
        coord.post({ t: "rename", seed: s } satisfies Bus); // reflect it in sibling tabs
        if (s === seed) resendName();
      };
      if (s !== seed) return announce();
      // Our own name: never shared without asking, and a reset stops sharing.
      if (!name) {
        setSharesName(false);
        return announce();
      }
      ui.askShareName(name, (share) => {
        setSharesName(share);
        announce();
      });
    });
  }

  /** Our own name or sharing choice changed: let peers see it now, not with the next fix. */
  function resendName(): void {
    if (coord.isLeader() && lastPos) flushSend();
  }

  // ---- avatar action menu (bubbles + info box) and follow mode ----------
  // Clicking a bee no longer jumps straight to rename; it opens two bubbles
  // (rename / follow) plus a small info box. Only one menu is open at a time.
  let followSeed: string | null = null; // seed the map keeps centered on, or null

  function onSelect(s: string): void {
    if (markers.openSeed() === s) {
      markers.closeMenu(); // clicking the already-open bee again dismisses it
      return;
    }
    markers.openMenu(s, buildMenuActions(s));
  }

  let followHolding = false;

  function setFollow(s: string | null): void {
    followSeed = s;
    markers.setPinned(s);
    syncFollowGestures();
  }

  function syncFollowGestures(): void {
    if (followSeed || followHolding) {
      map.dragPan.disable();
      map.touchZoomRotate.enable({ around: "center" });
      map.scrollZoom.enable({ around: "center" });
    } else {
      map.dragPan.enable();
      map.touchZoomRotate.enable();
      map.scrollZoom.enable();
    }
  }

  function popFollow(): void {
    const s = followSeed;
    if (!s) return;
    setFollow(null);
    markers.burstPin(s);
    refreshOpenMenu();
  }

  function toggleFollow(s: string): void {
    setFollow(followSeed === s ? null : s);
    if (followSeed) goTo(s); // snap to it immediately; subsequent updates just pan
    refreshOpenMenu();
  }

  attachFollowDrag(map, {
    isFollowing: () => followSeed !== null,
    onActive: (active) => {
      followHolding = active;
      if (!active) syncFollowGestures();
    },
    onStretch: (p) => {
      if (p > 0) markers.closeMenu();
      if (followSeed) markers.setPinStretch(followSeed, p);
    },
    onBurst: () => {
      popFollow();
      navigator.vibrate?.(15);
    },
    onSnapBack: () => {
      const p = followSeed ? markers.positionOf(followSeed) : null;
      if (p) map.easeTo({ center: p, duration: 260 });
    },
  });

  /** Pan (don't re-zoom) to keep the followed marker centered as it moves. */
  function maybeFollow(s: string): void {
    if (followSeed !== s || followHolding) return;
    const p = markers.positionOf(s);
    if (p) map.panTo(p, { duration: 500 });
  }

  function buildInfoHtml(s: string): string {
    const st = markers.status(s);
    if (!st) return "";
    const lines = [t("infoLastSeen", { t: st.lastSeen })];
    const said = sayOf(s);
    if (said) {
      lines.unshift(
        `<span class="mk-infobox-say">💬 ${esc(said.text)}</span>`,
        t("infoSaid", { t: relTime(Date.now() - said.localAt) })
      );
    }
    if (s === seed) {
      lines.push(t(connected ? "connOn" : "connOff"));
    } else {
      const selfPos = markers.positionOf(seed);
      const peerPos = markers.positionOf(s);
      if (selfPos && peerPos) {
        lines.push(t("infoDistance", { d: formatDistance(distanceMeters(selfPos, peerPos)) }));
      }
      lines.push(st.offline ? t("offlineStatus") : st.tier === "fresh" ? t("statusOnline") : t("statusNoSignal"));
    }
    return lines.map((l) => `<div>${l}</div>`).join("");
  }

  function buildMenuActions(s: string): MenuActions {
    return {
      following: followSeed === s,
      infoHtml: buildInfoHtml(s),
      onRename: () => {
        markers.closeMenu();
        onRename(s);
      },
      onZoom: () => goTo(s),
      onToggleFollow: () => toggleFollow(s),
      onSay:
        s === seed
          ? () => {
              markers.closeMenu();
              ui.openSay(ownMsgActive()?.text ?? null, (text) =>
                coord.isLeader() ? setOwnMessage(text) : coord.post({ t: "say", text } satisfies Bus)
              );
            }
          : undefined,
    };
  }

  /** Keep the open menu's info box / follow state current — called from the
   *  1s aging tick and right after actions that change it instantly. */
  function refreshOpenMenu(): void {
    const s = markers.openSeed();
    if (s) markers.updateMenu(s, buildMenuActions(s));
  }

  map.on("click", () => markers.closeMenu()); // tap empty map to dismiss
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") markers.closeMenu();
  });

  // ---- engine (runs in the LEADER tab only) ------------------------------
  let net: NetClient | null = null;
  let watchId: number | null = null;
  let heartbeatId: number | null = null;
  let lastPos: Position | null = null;
  let connected = false;
  let browserEntered = false; // has ANY tab of this browser entered the room?
  let engineLive = false; // has the leader's socket been opened?
  // The relay's ephemeral per-socket `id` (see net.ts onPeer/onLeft) -> identity
  // seed, so a `left` event (this peer's link actually dropped) can be resolved
  // back to which marker to mark offline. A reconnect gets a new `id`, so this
  // is repopulated from the next "loc" update rather than persisted.
  const connSeed = new Map<string, string>();

  // Single source of truth for the connection badge: update this tab and, if we're
  // the leader (the tab that owns the socket), mirror it to the follower tabs.
  function setConnected(c: boolean): void {
    connected = c;
    ui.setConnection(c ? "on" : "off");
    if (coord.isLeader()) coord.post({ t: "status", connected: c } satisfies Bus);
  }

  function locUpdate(pos: Position): PeerUpdate {
    const update: PeerUpdate = { k: "loc", seed, lat: pos.lat, lng: pos.lng, acc: pos.acc, hdg: pos.hdg, spd: pos.spd, at: Date.now() };
    const name = sharesName() ? customName(seed) : null;
    if (name) update.name = name;
    const own = ownMsgActive();
    if (own) {
      update.msg = own.text;
      update.msgAt = own.at;
    }
    return update;
  }

  // Cap outbound position updates (bus + network) at ~1/s. GPS can fire far
  // more often than that; our own marker still renders every fix (see
  // renderSelf below), only what leaves this tab is throttled. Leading edge
  // sends immediately if we're due; otherwise a single trailing timer catches
  // up with whatever `lastPos` is by the time it fires.
  const MIN_SEND_MS = 1000;
  let lastSendAt = 0;
  let sendPending = false;

  function flushSend(): void {
    if (!lastPos) return;
    lastSendAt = Date.now();
    coord.post({ t: "self", pos: lastPos } satisfies Bus);
    void net?.broadcast(locUpdate(lastPos));
  }

  function scheduleSend(): void {
    const elapsed = Date.now() - lastSendAt;
    if (elapsed >= MIN_SEND_MS) {
      flushSend();
    } else if (!sendPending) {
      sendPending = true;
      window.setTimeout(() => {
        sendPending = false;
        flushSend();
      }, MIN_SEND_MS - elapsed);
    }
  }

  function leaderStartShare(): void {
    if (watchId !== null) return; // already sharing (idempotent)
    if (!("geolocation" in navigator)) {
      ui.toast(t("noGeo"));
      return;
    }
    watchId = navigator.geolocation.watchPosition(
      (p) => {
        const pos: Position = {
          lat: p.coords.latitude,
          lng: p.coords.longitude,
          acc: Number.isFinite(p.coords.accuracy) ? p.coords.accuracy : null,
          hdg: Number.isFinite(p.coords.heading as number) ? (p.coords.heading as number) : null,
          spd: Number.isFinite(p.coords.speed as number) ? (p.coords.speed as number) : null,
        };
        lastPos = pos;
        renderSelf(pos); // our own marker stays fully smooth regardless of the send throttle
        scheduleSend();
      },
      (err) => {
        leaderStopShare();
        ui.toast(t(err.code === err.PERMISSION_DENIED ? "geoDenied" : "geoUnavailable"));
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 12000 }
    );
    // Desktop geolocation is static, so watchPosition may fire only once. Re-send
    // the last position on a heartbeat so our marker stays fresh for peers (and
    // the server's cached blob stays current for newcomers) even while stationary.
    heartbeatId = window.setInterval(() => {
      if (!lastPos) return;
      renderSelf(lastPos);
      flushSend();
    }, 10_000);
    ui.setSharing(true);
    coord.post({ t: "sharing", on: true } satisfies Bus);
    rememberSharing(true);
  }

  function leaderStopShare(): void {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    if (heartbeatId !== null) {
      clearInterval(heartbeatId);
      heartbeatId = null;
    }
    if (lastPos) void net?.broadcast({ k: "stop", seed });
    lastPos = null;
    if (ownMsg) {
      ownMsg = null;
      rememberOwnMsg();
      coord.post({ t: "own-msg", msg: null } satisfies Bus);
    }
    renderSelf(null);
    coord.post({ t: "self", pos: null } satisfies Bus);
    ui.setSharing(false);
    coord.post({ t: "sharing", on: false } satisfies Bus);
    rememberSharing(false);
  }

  function toggleShare(): void {
    if (watchId === null) leaderStartShare();
    else leaderStopShare();
  }

  /** Hand a freshly-opened follower the full current state in one shot. */
  function sendSnapshot(): void {
    if (!browserEntered) return; // nothing to show until the browser has entered
    const peers = markers
      .dump()
      .filter((e) => !e.self)
      .map((e) => ({
        seed: e.id,
        name: sharedNames.get(e.id),
        lat: e.pos.lat,
        lng: e.pos.lng,
        acc: e.pos.acc,
        hdg: e.pos.hdg,
        spd: e.pos.spd,
        at: e.at,
        msg: peerSays.get(e.id)?.text,
        msgAt: peerSays.get(e.id)?.at,
        msgAge: (() => {
          const said = peerSays.get(e.id);
          return said ? Date.now() - said.localAt : undefined;
        })(),
      }));
    coord.post({
      t: "snapshot",
      peers,
      self: lastPos,
      sharing: watchId !== null,
      presence,
      connected,
      ownMsg: ownMsgActive(),
    } satisfies Bus);
  }

  /** Open the leader's socket (once) if the browser has entered. Idempotent. */
  function ensureConnected(): void {
    if (engineLive || !coord.isLeader() || !net || !browserEntered) return;
    engineLive = true;
    net.connect();
    try {
      if (sessionStorage.getItem(shareKey) === "1") {
        ownMsg = ownMsg ?? restoreOwnMsg();
        leaderStartShare();
      }
    } catch {
      /* private mode */
    }
  }

  // Built the instant this tab wins leadership (immediately for a lone tab, or
  // later if promoted after the previous leader closed). If the browser had
  // already entered, connect right away so presence is seamless across handoff.
  function buildEngine(): void {
    net = new NetClient(keys, cid, {
      // Markers are keyed by identity seed (stable across reconnects), so a dropped
      // and restored connection updates the same marker instead of duplicating it.
      onPeer(id, raw: PeerUpdate) {
        let update: Incoming = raw;
        // Ignore replays of our own identity. The server replays each peer's last
        // cached blob on join, so a lingering old socket would otherwise feed us
        // our own stale "stop"/ghost. Our own marker is owned by sharing.
        if (update.seed === seed) return;
        if (update.k === "loc") {
          const now = Date.now();
          if (update.at < now - LINGER_MS) return;
          const msgAge = update.msgAt !== undefined ? Math.max(0, update.at - update.msgAt) : undefined;
          update = { ...update, at: Math.min(update.at, now + 5000), msgAge };
        }
        connSeed.set(id, update.seed); // so a later "left" for this id resolves to a marker
        markers.setOffline(update.seed, false); // fresh data => the link is fine again
        renderPeer(update);
        coord.post({ t: "peer", u: update } satisfies Bus);
      },
      // The relay connection for this peer dropped. Don't remove the marker —
      // it lingers up to LINGER_MS then self-removes (see markers.ts) — but do
      // surface that the link, not just the position, is stale.
      onLeft(id) {
        const s = connSeed.get(id);
        connSeed.delete(id);
        if (!s) return;
        markers.setOffline(s, true);
        coord.post({ t: "offline", seed: s, off: true } satisfies Bus);
      },
      onRequest() {
        if (lastPos) scheduleSend();
      },
      onStatus(c) {
        setConnected(c);
      },
      onPresence(n) {
        presence = n;
        refreshRoster();
        coord.post({ t: "presence", n } satisfies Bus);
      },
      onFatal(reason) {
        ui.setConnection("off");
        ui.toast(t(reason === "invalid-room" ? "fatalInvalidRoom" : "fatalRejected"));
        coord.post({ t: "fatal", reason } satisfies Bus);
      },
    });
    ensureConnected();
  }

  // ---- cross-tab coordination -------------------------------------------
  // Exactly one tab per browser+room becomes leader (owns socket + GPS); the rest
  // follow. Scoped per roomId, so a different room in another tab is independent.
  const coord = createCoordinator(keys.roomId, buildEngine);

  coord.onMessage((m: Bus) => {
    switch (m.t) {
      case "hello":
        if (coord.isLeader()) sendSnapshot(); // self-guards on browserEntered
        break;
      case "enter":
        // Another tab entered -> the browser is present. Dismiss our own gate and,
        // if we're the (idle) leader, open the connection now.
        browserEntered = true;
        rememberRoom(roomSecret, roomId);
        ui.dismissWelcome();
        ensureConnected();
        break;
      case "snapshot":
        if (coord.isLeader()) break; // only followers consume snapshots
        browserEntered = true;
        rememberRoom(roomSecret, roomId);
        ui.dismissWelcome();
        ownMsg = m.ownMsg;
        for (const p of m.peers) {
          renderPeer({
            k: "loc",
            seed: p.seed,
            name: p.name,
            lat: p.lat,
            lng: p.lng,
            acc: p.acc,
            hdg: p.hdg,
            spd: p.spd,
            at: p.at,
            msg: p.msg,
            msgAt: p.msgAt,
            msgAge: p.msgAge,
          });
        }
        renderSelf(m.self);
        ui.setSharing(m.sharing);
        presence = m.presence;
        connected = m.connected;
        ui.setConnection(m.connected ? "on" : "off");
        refreshRoster();
        break;
      case "peer":
        if (!coord.isLeader()) renderPeer(m.u);
        break;
      case "self":
        if (!coord.isLeader()) renderSelf(m.pos);
        break;
      case "sharing":
        if (!coord.isLeader()) ui.setSharing(m.on);
        break;
      case "presence":
        if (!coord.isLeader()) {
          presence = m.n;
          refreshRoster();
        }
        break;
      case "status":
        if (!coord.isLeader()) setConnected(m.connected);
        break;
      case "fatal":
        if (!coord.isLeader()) {
          ui.setConnection("off");
          ui.toast(t(m.reason === "invalid-room" ? "fatalInvalidRoom" : "fatalRejected"));
        }
        break;
      case "rename": {
        // A custom name changed in some tab. Re-resolve it everywhere, and if
        // it was ours, the leader tells the room.
        markers.rename(m.seed, rosterName(m.seed));
        if (m.seed === seed) resendName();
        const e = roster.get(m.seed);
        if (e) {
          e.name = rosterName(m.seed);
          refreshRoster();
        }
        break;
      }
      case "toggle-share":
        if (coord.isLeader()) toggleShare();
        break;
      case "offline":
        if (!coord.isLeader()) markers.setOffline(m.seed, m.off);
        break;
      case "say":
        if (coord.isLeader()) setOwnMessage(m.text);
        break;
      case "own-msg":
        if (!coord.isLeader()) {
          ownMsg = m.msg;
          rememberOwnMsg();
          paintOwnSay(true);
          refreshOpenMenu();
        }
        break;
    }
  });

  // Entry gate: nothing touches the network (or geolocation) until the user
  // actively enters via the splash — becoming present is a deliberate act. Once
  // ANY tab of this browser has entered, sibling tabs auto-dismiss (consent was
  // given for the browser), so you don't confirm the gate once per tab.
  const doEnter = () => {
    if (browserEntered) return;
    browserEntered = true;
    rememberRoom(roomSecret, roomId);
    coord.post({ t: "enter" } satisfies Bus); // tell siblings the browser is present
    ensureConnected(); // connects only if we're the leader; else the leader will
  };
  ui.openWelcome(doEnter);
  // Ask an already-present leader for a snapshot; if one answers, our gate is
  // auto-dismissed. A lone / first tab gets no reply and keeps its gate.
  coord.post({ t: "hello" } satisfies Bus);

  // Returning from standby / a tab switch can leave the socket frozen and pauses
  // geolocation. Only the leader owns the socket, so only it resyncs; followers
  // simply keep rendering what the leader relays.
  const resume = () => {
    if (coord.isLeader() && engineLive && document.visibilityState === "visible") net?.resync();
  };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", resume);

  // A dropped network (e.g. Wi-Fi off) rarely fires the socket's `onclose`, so the
  // badge would otherwise wrongly stay green. The browser's offline event is
  // immediate and reliable — reflect it at once. Coming back online, `resume`
  // above reconnects the leader, which flips the badge green again.
  window.addEventListener("offline", () => setConnected(false));

  // Age markers once a second; keep the roster in sync when peers time out. Runs
  // in every tab, since every tab renders its own markers.
  setInterval(() => {
    const now = Date.now();
    for (const [s, v] of peerSays) {
      if (now - v.localAt < MSG_TTL_MS) continue;
      peerSays.delete(s);
      markers.say(s, null, false);
    }
    if (ownMsg && !ownMsgActive()) {
      ownMsg = null;
      rememberOwnMsg();
      paintOwnSay(false);
    }
    for (const id of markers.tick()) {
      for (const [c, s] of connSeed) if (s === id) connSeed.delete(c);
      peerSays.delete(id);
      roster.delete(id);
      if (followSeed === id) setFollow(null);
    }
    refreshRoster();
    refreshOpenMenu(); // keep "last seen" / distance live while a menu is open
  }, 1000);

  // Deliberately no "stop" on pagehide: simply closing the tab or losing signal
  // should let peers keep the ghost for a while, not remove it instantly. Only
  // the explicit "Teilen stoppen" button broadcasts a stop.
}

void main();
