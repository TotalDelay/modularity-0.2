import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePng, encodePng, shrink } from "./png.ts";
import type { Rgba } from "./png.ts";
import { fitPicture, pictureSize, whyTooBig } from "./pictures.ts";
import { makeLab, tempFolder } from "./testing.ts";
import type { Tool } from "./types.ts";

// Small PNGs of every kind, written by another program (ImageMagick), with the RGBA it reads from each.
// [the PNG, its pixels as RGBA], both base64. 7 × 5 px.
const FIXTURES: Record<string, [string, string]> = {
  palette: ["iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAMAAAC+RAbqAAAAElBMVEX/////AAAA/wAAAP8KFB7IZDIiBfrZAAAAAXRSTlMAQObYZgAAABhJREFUCNdjYGRigAJmZmYsNAsQMDCwAgADFAA0BCk7vQAAAABJRU5ErkJggg==", "/wAA/wD/AP////8A////AP///wD///8A////AP///wD///8AAAD//wAA//8AAP//////AP///wD///8A////AAAA//8AAP//AAD//////wD///8A////AP///wAAAP//AAD//wAA//////8A////AAoUHv8KFB7/ChQe/woUHv////8A////AMhkMv8="],
  gray1: ["iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFAQAAAACh4ct1AAAADElEQVQI12NwYIACAAJKAEFjTUu2AAAAAElFTkSuQmCC", "AAAA//////8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8="],
  graya16: ["iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFEAQAAABzA+IQAAAAPUlEQVQI12MwM/v/f9u2hgYGLIARxhAS+v8fxn73jpGRgYGBgYkBD8ArySgsjDCOgYGB4e1biJFlZWfOAACKPw9hVLCoAAAAAABJRU5ErkJggg==", "NjY2/7a2toAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEhIS/xISEv8SEhL/AAAAAAAAAAAAAAAAAAAAABISEv8SEhL/EhIS/wAAAAAAAAAAAAAAAAAAAAASEhL/EhIS/xISEv8AAAAAAAAAABMTE/8TExP/ExMT/xMTE/8AAAAAAAAAAHZ2dsw="],
  rgb16i: ["iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFEAIAAAEhb41aAAAAB3RJTUUH6gsPEDIwgzd0rgAAADtJREFUCNdj+P+fAQlwcYmIyMkxYAJGiMy+fQEBIiJI4hDtSIagmocC4FIQs5DtYsSpFuECqBomBqIBAC9yEB8qgNSEAAAAAElFTkSuQmCC", "/wAA/wD/AP8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/AAD//wAA//8AAP//AAAA/wAAAP8AAAD/AAAA/wAA//8AAP//AAD//wAAAP8AAAD/AAAA/wAAAP8AAP//AAD//wAA//8AAAD/AAAA/woUHv8KFB7/ChQe/woUHv8AAAD/AAAA/8hkMv8="],
  rgba8i: ["iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAYAAAH+ncZOAAAAB3RJTUUH6gsPEDIwgzd0rgAAAENJREFUCNd9jLEJADEMA89funbtmX6kTJYNMpNSxClCIAcCiQMhEAB4ZLXCPFL9j1FbWgEQjZMyHqn9ZJddvwbw8WACCmUSV/W21qoAAAAASUVORK5CYII=", "/wAA/wD/AIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//wAA//8AAP//AAAAAAAAAAAAAAAAAAAAAAAA//8AAP//AAD//wAAAAAAAAAAAAAAAAAAAAAAAP//AAD//wAA//8AAAAAAAAAAAoUHv8KFB7/ChQe/woUHv8AAAAAAAAAAMhkMsw="],
  gray4i: ["iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFBAAAAAEeBnSTAAAAH0lEQVQI12NIYGBgMABiMwYmBQYgh4mBwRjIVVKAEAAkLAICxCIo7QAAAABJRU5ErkJggg==", "ZmZm/2ZmZv8AAAD/AAAA/wAAAP8AAAD/AAAA/wAAAP8AAAD/IiIi/yIiIv8iIiL/AAAA/wAAAP8AAAD/AAAA/yIiIv8iIiL/IiIi/wAAAP8AAAD/AAAA/wAAAP8iIiL/IiIi/yIiIv8AAAD/AAAA/zMzM/8zMzP/MzMz/zMzM/8AAAD/AAAA/2ZmZv8="],
};

const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

/** A picture with a pattern, or random noise (which does not compress, so it is heavy). */
function pattern(width: number, height: number, alpha = false, noise = false): Rgba {
  const data = noise ? new Uint8Array(randomBytes(width * height * 4)) : new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (!noise) {
        data[at] = (x * 7) & 0xff;
        data[at + 1] = (y * 3) & 0xff;
        data[at + 2] = (x ^ y) & 0xff;
      }
      if (!alpha) data[at + 3] = 255;
      else if (!noise) data[at + 3] = (x + y) & 0xff;
    }
  }
  return { width, height, data };
}

test("every kind of PNG reads as another program reads it (palette, 1 to 16 bits, grey, alpha, interlaced)", () => {
  for (const [name, [png, rgba]] of Object.entries(FIXTURES)) {
    const picture = decodePng(fromBase64(png));
    const expected = fromBase64(rgba);
    assert.equal(picture.width, 7, name);
    assert.equal(picture.height, 5, name);
    assert.equal(picture.data.length, expected.length, name);
    for (let at = 0; at < expected.length; at += 4) {
      const alpha = expected[at + 3]!;
      assert.ok(Math.abs(picture.data[at + 3]! - alpha) <= 1, `${name} pixel ${at / 4} alpha`);
      if (alpha === 0) continue; // the colour of a fully clear pixel does not matter
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(picture.data[at + c]! - expected[at + c]!) <= 1, `${name} pixel ${at / 4} channel ${c}`);
    }
  }
});

test("a written PNG reads back the same, as RGB when opaque and RGBA otherwise", () => {
  for (const alpha of [false, true]) {
    const picture = pattern(37, 23, alpha);
    const png = encodePng(picture);
    assert.equal(png[25], alpha ? 6 : 2, "colour type");
    assert.deepEqual(decodePng(png), picture);
  }
});

test("shrinking averages the pixels each new pixel covers, colours weighted by alpha", () => {
  const picture: Rgba = { width: 2, height: 1, data: Uint8Array.from([200, 0, 0, 255, 0, 0, 200, 0]) };
  assert.deepEqual(shrink(picture, 1, 1).data, Uint8Array.from([200, 0, 0, 128]));
  const grey = shrink({ width: 4, height: 2, data: new Uint8Array(32).fill(100) }, 2, 1);
  assert.deepEqual(grey.data, new Uint8Array(8).fill(100));
});

test("sizes are read from the start of PNG, JPEG, GIF and WebP files", () => {
  assert.deepEqual(pictureSize(encodePng(pattern(30, 20))), { width: 30, height: 20 });
  const gif = Buffer.alloc(16);
  gif.write("GIF89a", 0, "latin1");
  gif.writeUInt16LE(640, 6);
  gif.writeUInt16LE(480, 8);
  assert.deepEqual(pictureSize(gif), { width: 640, height: 480 });
  assert.deepEqual(pictureSize(jpeg(4000, 3000)), { width: 4000, height: 3000 });
  const webp = Buffer.alloc(32);
  webp.write("RIFF", 0, "latin1");
  webp.write("WEBPVP8X", 8, "latin1");
  webp.writeUIntLE(2999, 24, 3);
  webp.writeUIntLE(1999, 27, 3);
  assert.deepEqual(pictureSize(webp), { width: 3000, height: 2000 });
  assert.equal(pictureSize(Uint8Array.from([1, 2, 3])), undefined);
});

/** The start of a JPEG file: an APP0 segment, then a frame header with the size. */
function jpeg(width: number, height: number, padding = 0): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc0, 0);
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, frame, Buffer.alloc(padding)]);
}

const limits = { maxSide: 2000, maxBytes: 1_000_000 };

test("fitting: a picture that fits is left alone; a PNG too wide or too heavy is shrunk until it fits", () => {
  assert.equal(fitPicture(encodePng(pattern(300, 200)), limits), undefined);
  const wide = fitPicture(encodePng(pattern(3000, 900)), limits);
  assert.ok(wide);
  assert.deepEqual(pictureSize(wide), { width: 2000, height: 600 });
  assert.equal(whyTooBig(wide, limits), undefined);

  const heavy = encodePng(pattern(800, 800, true, true));
  assert.ok(heavy.length > limits.maxBytes, `the noise picture is ${heavy.length} bytes`);
  const fitted = fitPicture(heavy, limits);
  assert.ok(fitted && fitted.length <= limits.maxBytes);
  const size = pictureSize(fitted)!;
  assert.ok(size.width < 800 && size.width === size.height);
});

test("fitting: a JPEG, GIF or WebP over the limits cannot be shrunk here and says why", () => {
  assert.equal(fitPicture(jpeg(1000, 800), limits), undefined);
  assert.throws(() => fitPicture(jpeg(4000, 3000), limits),
    { message: "it is 4000 × 3000 px (at most 2000 px a side), and this app can shrink only PNG pictures by itself" });
  assert.throws(() => fitPicture(jpeg(100, 100, 1_200_000), limits), /it is 1\.1 MB \(at most 1\.0 MB\), and this app can shrink only PNG/);
  assert.throws(() => fitPicture(Uint8Array.from([1, 2, 3]), limits), /its size cannot be read/);
});

test("before each call a too-large PNG is shrunk, saved beside the original, and the message points to it", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "Seen." }], [{ type: "text", text: "Again." }]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  const big = encodePng(pattern(2600, 300));
  await lab.sessions.send(session.id, "Look", [{ data: big, mediaType: "image/png" }]);
  await lab.sessions.whenIdle(session.id);
  const folder = join(lab.dataDir, "sessions", session.id);

  const sent = lab.fake.requests[0]?.messages[0]?.content[0];
  assert.ok(sent?.type === "image");
  assert.equal(sent.path, join(folder, "images/0001-fit2000.png"));
  assert.deepEqual(pictureSize(await readFile(sent.path)), { width: 2000, height: 230 });
  assert.deepEqual(await readFile(join(folder, "images/0001.png")), big, "the original stays");
  const view = await lab.sessions.loadSession(session.id);
  assert.deepEqual(view.messages[0]?.content[0], { type: "image", path: "images/0001-fit2000.png", mediaType: "image/png" });
  assert.match(view.meta[0]?.changes[0]?.what ?? "", /^picture fitted for Fake: images\/0001\.png → images\/0001-fit2000\.png$/);
  const stored = (await readFile(join(folder, "messages.jsonl"), "utf8")).split("\n")[0]!;
  assert.match(stored, /images\/0001-fit2000\.png/);

  await lab.sessions.send(session.id, "Again");
  await lab.sessions.whenIdle(session.id);
  assert.equal((lab.fake.requests[1]?.messages[0]?.content[0] as { path: string }).path, sent.path);
  assert.equal((await lab.sessions.loadSession(session.id)).meta[0]?.changes.length, 1, "fitted once only");
});

test("a picture that cannot be fitted (here from a tool) makes the turn fail with the reason; nothing more is sent", async (t) => {
  const folder = await tempFolder(t);
  const shot: Tool = {
    name: "shot", description: "Gives a picture.", inputSchema: { type: "object" },
    run: async () => {
      const path = join(folder, "shot.jpg");
      await writeFile(path, jpeg(4000, 3000));
      return { content: [{ type: "image", path, mediaType: "image/jpeg" }] };
    },
  };
  const lab = await makeLab(t, [[{ type: "toolCall", id: "c1", name: "shot", input: {} }], [{ type: "text", text: "never" }]], { tools: [shot] });
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await lab.sessions.send(session.id, "Look");
  await lab.sessions.whenIdle(session.id);
  assert.equal(lab.fake.requests.length, 1);
  const view = await lab.sessions.loadSession(session.id);
  assert.equal(view.session.state, "error");
  assert.equal(view.session.error,
    "The picture 0001.jpg cannot be sent to Fake: it is 4000 × 3000 px (at most 2000 px a side), and this app can shrink only PNG pictures by itself. Nothing was sent.");
  assert.equal((await lab.events.waitFor("turn.error")).message, view.session.error);
});

test("a picture over the limits that cannot be shrunk is refused at once, before it joins the conversation", async (t) => {
  const lab = await makeLab(t, [[{ type: "text", text: "Seen." }]]);
  const session = await lab.sessions.createSession({ environmentId: lab.environmentId, agentModuleId: lab.agentId });
  await assert.rejects(lab.sessions.send(session.id, "Look", [{ data: jpeg(4000, 3000), mediaType: "image/jpeg" }]), {
    message: "Picture 1 cannot be sent to Fake: it is 4000 × 3000 px (at most 2000 px a side), and this app can shrink only PNG " +
      "pictures by itself. Send a smaller copy or a PNG.",
  });
  const view = await lab.sessions.loadSession(session.id);
  assert.equal(view.messages.length, 0);
  assert.equal(view.session.state, "idle");
  await lab.sessions.send(session.id, "Look", [{ data: jpeg(1000, 800), mediaType: "image/jpeg" }, { data: encodePng(pattern(2600, 300)), mediaType: "image/png" }]);
  await lab.sessions.whenIdle(session.id);
  assert.equal(lab.fake.requests.length, 1);
});
