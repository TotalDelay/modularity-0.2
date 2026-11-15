/// <reference lib="dom" />
// The page's side of the one live event stream (GET /events).
// One broken listener never stops the others from hearing events. After the stream drops and comes
// back, listeners get { type: "reconnected" } and should reload what they show: events sent while
// it was down are lost. The app sends a "ping" every 20 s; when pings stop coming, the stream is
// treated as dead and reopened.

export type LiveEvent = { type: string; [key: string]: unknown };
export type LiveState = "connecting" | "live" | "lost";

const RETRY_MS = 1500;
const QUIET_LIMIT_MS = 50_000;

const eventListeners = new Set<(event: LiveEvent) => void>();
const stateListeners = new Set<(state: LiveState) => void>();
let state: LiveState = "connecting";
let started = false;

// Hears every live event (except pings). Returns a function that stops listening.
export function onLiveEvent(listener: (event: LiveEvent) => void): () => void {
  eventListeners.add(listener);
  return () => { eventListeners.delete(listener); };
}

// Hears the connection state, starting with the current one. Returns a function that stops listening.
export function onLiveState(listener: (state: LiveState) => void): () => void {
  stateListeners.add(listener);
  listener(state);
  return () => { stateListeners.delete(listener); };
}

export function liveState(): LiveState {
  return state;
}

function setState(next: LiveState): void {
  if (next === state) return;
  state = next;
  for (const listener of [...stateListeners]) {
    try { listener(state); } catch (error) { console.error("live state listener failed", error); }
  }
}

function tell(event: LiveEvent): void {
  for (const listener of [...eventListeners]) {
    try { listener(event); } catch (error) { console.error("live event listener failed", event.type, error); }
  }
}

// Opens the stream and keeps it open for as long as the page lives.
export function startLive(url = "/events"): void {
  if (started) return;
  started = true;
  let dropped = false;
  let lastData = 0;
  let pinged = false;

  function connect(): void {
    const source = new EventSource(url);
    let watch: ReturnType<typeof setInterval> | undefined;
    const lost = () => {
      source.close();
      clearInterval(watch);
      dropped = true;
      setState("lost");
      setTimeout(connect, RETRY_MS);
    };
    source.onopen = () => {
      lastData = Date.now();
      setState("live");
      if (dropped) { dropped = false; tell({ type: "reconnected" }); }
    };
    source.onmessage = (message) => {
      lastData = Date.now();
      let event: LiveEvent;
      try {
        event = JSON.parse(message.data);
      } catch (error) {
        console.error("live event is not JSON", message.data, error);
        return;
      }
      if (event.type === "ping") { pinged = true; return; }
      tell(event);
    };
    source.onerror = lost;
    watch = setInterval(() => { if (pinged && Date.now() - lastData > QUIET_LIMIT_MS) lost(); }, 10_000);
  }
  connect();
}
