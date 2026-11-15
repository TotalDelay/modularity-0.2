/// <reference lib="dom" />
// The chat's scrolling (CARRY-OVER U1, U2, U6, U7, U8):
// - it follows new output only while the reader is at the bottom (within 4 px); any scroll up stops
//   following at once, and nothing moves the view until they come back or click "Back to bottom"
//   (shown once 3 or more blocks lie below the view);
// - every change of the content goes through keep(): the first block in view stays where it was;
// - when the box gets shorter or taller (the typing box grows, the window is resized) its bottom edge stays;
// - a mouse wheel notch becomes a share of the box's height with a short glide; touchpad steps stay.
// The scroll box is never rebuilt, so its place is never lost; a new session starts at the bottom.
import { atBottom, wheelStep } from "./logic.ts";

export type Follower = {
  keep(patch: () => void): void;
  /** Goes to the bottom and follows again. */
  toBottom(): void;
  following(): boolean;
  dispose(): void;
};

const GLIDE_MS = 140;

export function createFollower(scroller: HTMLElement, content: HTMLElement, backButton: HTMLElement): Follower {
  let follow = true;
  let anchor: { key: string; offset: number } | null = null;
  let lastHeight = scroller.clientHeight;
  let glide: { from: number; to: number; started: number; frame: number } | null = null;

  const blocks = () => [...content.children] as HTMLElement[];

  function remember(): void {
    const top = scroller.getBoundingClientRect().top;
    const first = blocks().find((block) => block.getBoundingClientRect().bottom > top + 1);
    anchor = first?.dataset.key ? { key: first.dataset.key, offset: first.getBoundingClientRect().top - top } : null;
  }

  function restore(): void {
    if (!anchor) return;
    const block = blocks().find((child) => child.dataset.key === anchor!.key);
    if (!block) return;
    const now = block.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const shift = now - anchor.offset;
    if (Math.abs(shift) >= 1) scroller.scrollTop += shift;
  }

  function showBack(): void {
    if (follow) { backButton.hidden = true; return; }
    const bottom = scroller.getBoundingClientRect().bottom;
    let below = 0;
    for (const block of blocks()) if (block.getBoundingClientRect().top >= bottom) below++;
    backButton.hidden = below < 3;
  }

  function stickToBottom(): void {
    scroller.scrollTop = scroller.scrollHeight;
  }

  // Scroll events arrive late (the content may have grown meanwhile) and the browser moves the place
  // itself when the content gets shorter for a moment. So a move up stops following only when the
  // reader did it (wheel, keys, dragging the scroll bar, touch); any other move while following goes
  // back to the bottom.
  let lastTop = scroller.scrollTop;
  let userAt = 0;
  let pointerDown = false;
  const byUser = () => pointerDown || performance.now() - userAt < 600;
  const onScroll = () => {
    const top = scroller.scrollTop;
    if (atBottom(top, scroller.scrollHeight, scroller.clientHeight)) follow = true;
    else if (top < lastTop - 1 && byUser()) follow = false;
    else if (follow) stickToBottom();
    lastTop = scroller.scrollTop;
    remember();
    showBack();
  };
  const onPointerDown = () => { pointerDown = true; userAt = performance.now(); };
  const onPointerUp = () => { pointerDown = false; };
  const onTouch = () => { userAt = performance.now(); };

  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey) return;
    userAt = performance.now();
    const row = parseFloat(getComputedStyle(content).lineHeight) || 24;
    const step = wheelStep(event.deltaY, event.deltaMode, scroller.clientHeight, row);
    if (step === null) {
      if (event.deltaY < 0) follow = false;
      return;
    }
    event.preventDefault();
    if (step < 0) follow = false;
    const max = scroller.scrollHeight - scroller.clientHeight;
    const from = scroller.scrollTop;
    const to = Math.max(0, Math.min(max, (glide ? glide.to : from) + step));
    if (glide) cancelAnimationFrame(glide.frame);
    const started = performance.now();
    const tick = (now: number) => {
      if (!glide) return;
      const t = Math.min(1, (now - started) / GLIDE_MS);
      const eased = 1 - (1 - t) * (1 - t);
      scroller.scrollTop = glide.from + (glide.to - glide.from) * eased;
      if (t < 1) glide.frame = requestAnimationFrame(tick);
      else glide = null;
    };
    glide = { from, to, started, frame: requestAnimationFrame(tick) };
  };

  const onKey = (event: KeyboardEvent) => {
    userAt = performance.now();
    if (["PageUp", "ArrowUp", "Home"].includes(event.key)) follow = false;
  };

  // The box changed height (typing box, window): keep its bottom edge. The content changed height
  // (a picture loaded): keep the first block in view, or the bottom while following.
  const resized = new ResizeObserver(() => {
    const height = scroller.clientHeight;
    if (follow) stickToBottom();
    else if (height !== lastHeight) scroller.scrollTop += lastHeight - height;
    else restore();
    lastHeight = height;
    remember();
    showBack();
  });
  resized.observe(scroller);
  resized.observe(content);

  scroller.addEventListener("scroll", onScroll, { passive: true });
  scroller.addEventListener("wheel", onWheel, { passive: false });
  scroller.addEventListener("keydown", onKey);
  scroller.addEventListener("pointerdown", onPointerDown);
  addEventListener("pointerup", onPointerUp);
  scroller.addEventListener("touchmove", onTouch, { passive: true });
  backButton.addEventListener("click", () => { follow = true; stickToBottom(); showBack(); });

  return {
    keep(patch) {
      if (follow) {
        patch();
        stickToBottom();
      } else {
        remember();
        patch();
        restore();
      }
      remember();
      showBack();
    },
    toBottom() {
      follow = true;
      stickToBottom();
      showBack();
    },
    following: () => follow,
    dispose() {
      resized.disconnect();
      if (glide) cancelAnimationFrame(glide.frame);
      glide = null;
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("keydown", onKey);
      scroller.removeEventListener("pointerdown", onPointerDown);
      removeEventListener("pointerup", onPointerUp);
      scroller.removeEventListener("touchmove", onTouch);
    },
  };
}
