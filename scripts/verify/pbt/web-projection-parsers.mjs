import assert from "node:assert/strict";
import { toLocalDateKey } from "../../../dist/web/desk/meta.js";
import { parseDeskDispatch, parseDeskUpdates } from "../../../dist/web/desk/parsers.js";
import { projectTimelineEntries } from "../../../dist/web/desk/projection.js";
import { runProperty } from "../pbt-harness.mjs";

function escapeAttr(val) {
  return val
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeBody(val) {
  return val.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function randomText(rng, idx, prefix) {
  const specials = ["&", "<tag>", '"quoted"', "中文🚀", "multi\nline"];
  const pick = specials[Math.floor(rng() * specials.length)];
  const n = Math.floor(rng() * 10000);
  return `${prefix}-${idx}-${n} ${pick}`;
}

function verifyParsersXmlRoundtripAndFuzz() {
  runProperty(
    "parsers-xml-roundtrip-and-fuzz",
    32,
    (rng, idx) => ({
      topicId: `topic-${idx}-${Math.floor(rng() * 99)}`,
      topicTitle: randomText(rng, idx, "主题"),
      workerId: `worker-${idx}-${Math.floor(rng() * 99)}`,
      brief: randomText(rng, idx, "Brief"),
      prompt: randomText(rng, idx, "Prompt"),
      summary: randomText(rng, idx, "Summary"),
      content: randomText(rng, idx, "UpdateBody"),
      checkpointId: rng() > 0.4 ? `cp-${idx}-${Math.floor(rng() * 1000)}` : "",
      wrappedUntrusted: rng() > 0.5,
      fuzz: `${randomText(rng, idx, "fuzz")}</desk-updates><update`,
    }),
    (sample) => {
      const dispatchXml = [
        `<desk-dispatch topicId="${escapeAttr(sample.topicId)}"`,
        ` topicTitle="${escapeAttr(sample.topicTitle)}"`,
        ` workerSessionId="${escapeAttr(sample.workerId)}"`,
        ` brief="${escapeAttr(sample.brief)}">`,
        escapeBody(sample.prompt),
        "</desk-dispatch>",
      ].join("");

      const parsedDispatch = parseDeskDispatch(dispatchXml);
      assert(parsedDispatch !== null, "valid <desk-dispatch> must parse");
      assert.equal(parsedDispatch.topicId, sample.topicId);
      assert.equal(parsedDispatch.topicTitle, sample.topicTitle);
      assert.equal(parsedDispatch.workerSessionId, sample.workerId);
      assert.equal(parsedDispatch.brief, sample.brief);
      assert.equal(parsedDispatch.prompt, sample.prompt.trim());

      const dispatchJsonFrame = [
        "[[desk-dispatch]]",
        JSON.stringify({
          topicId: sample.topicId,
          topicTitle: sample.topicTitle,
          workerSessionId: sample.workerId,
          brief: sample.brief,
          prompt: sample.prompt,
        }),
        "[[/desk-dispatch]]",
      ].join("\n");
      const parsedJsonDispatch = parseDeskDispatch(dispatchJsonFrame);
      assert(parsedJsonDispatch !== null, "valid [[desk-dispatch]] JSON frame must parse");
      assert.equal(parsedJsonDispatch.topicId, sample.topicId);
      assert.equal(parsedJsonDispatch.topicTitle, sample.topicTitle);
      assert.equal(parsedJsonDispatch.workerSessionId, sample.workerId);
      assert.equal(parsedJsonDispatch.brief, sample.brief);
      assert.equal(parsedJsonDispatch.prompt, sample.prompt.trim());
      assert.equal(parseDeskDispatch("[[desk-dispatch]]\n{not-json\n[[/desk-dispatch]]"), null);

      const bodyInner = sample.wrappedUntrusted
        ? `<untrusted-content>${escapeBody(sample.content)}</untrusted-content>`
        : escapeBody(sample.content);
      const cpAttr = sample.checkpointId
        ? ` checkpointId="${escapeAttr(sample.checkpointId)}"`
        : "";
      const updatesXml = [
        `<desk-updates count="1" summary="${escapeAttr(sample.summary)}">`,
        `<update kind="worker_done" topicId="${escapeAttr(sample.topicId)}"`,
        ` topicTitle="${escapeAttr(sample.topicTitle)}"`,
        ` workerSessionId="${escapeAttr(sample.workerId)}"${cpAttr}>`,
        bodyInner,
        "</update></desk-updates>",
      ].join("");

      const parsedUpdates = parseDeskUpdates(updatesXml);
      assert(parsedUpdates !== null, "valid <desk-updates> must parse");
      assert.equal(parsedUpdates.count, 1);
      assert.equal(parsedUpdates.summary, sample.summary);
      assert.equal(parsedUpdates.items.length, 1);
      assert.equal(parsedUpdates.items[0].workerSessionId, sample.workerId);
      assert.equal(parsedUpdates.items[0].content, sample.content.trim());
      assert.equal(parsedUpdates.items[0].checkpointId, sample.checkpointId || undefined);

      // Fuzzed non-matching strings must never throw.
      assert.equal(parseDeskDispatch(sample.fuzz), null);
      assert.equal(parseDeskUpdates(sample.fuzz), null);
    },
  );
}

function collectEntryMessageIds(entry) {
  if (entry.kind === "execution_unit") {
    const ids = [];
    if (entry.dispatchMsg) ids.push(entry.dispatchMsg.id);
    if (entry.updatesMsg) ids.push(entry.updatesMsg.id);
    return ids;
  }
  return [entry.msg.id];
}

function verifyProjectionConservationAndCollapse() {
  runProperty(
    "projection-message-conservation-and-collapse",
    32,
    (rng, idx) => {
      const count = 4 + Math.floor(rng() * 12);
      const messages = [];
      let pairedExpected = false;
      let mismatchedExpected = false;

      // Inject deterministic adjacent matching pair + non-matching pair, plus random messages.
      for (let i = 0; i < count; i += 1) {
        const id = `m-${idx}-${i}`;
        const kindRoll = rng();
        if (i === 1 && count >= 4) {
          const wId = `w-match-${idx}`;
          const tId = `t-match-${idx}`;
          const dispatchText =
            idx % 2 === 0
              ? `[[desk-dispatch]]\n${JSON.stringify({
                  topicId: tId,
                  topicTitle: "T",
                  workerSessionId: wId,
                  brief: "b",
                  prompt: "p",
                })}\n[[/desk-dispatch]]`
              : `<desk-dispatch topicId="${tId}" topicTitle="T" workerSessionId="${wId}" brief="b">p</desk-dispatch>`;
          messages.push({
            id: `${id}-d`,
            author: "assistant",
            text: dispatchText,
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          messages.push({
            id: `${id}-u`,
            author: "user",
            text: `<desk-updates count="1" summary="done"><update kind="worker_done" topicId="${tId}" topicTitle="T" workerSessionId="${wId}">ok</update></desk-updates>`,
            createdAt: "2026-01-01T00:00:01.000Z",
          });
          pairedExpected = true;
          continue;
        }
        if (i === 3 && count >= 6) {
          messages.push({
            id: `${id}-d-nomatch`,
            author: "assistant",
            text: `<desk-dispatch topicId="t-a-${idx}" topicTitle="A" workerSessionId="w-a-${idx}" brief="b">p</desk-dispatch>`,
            createdAt: "2026-01-01T00:00:02.000Z",
          });
          messages.push({
            id: `${id}-u-nomatch`,
            author: "user",
            text: `<desk-updates count="1" summary="other"><update kind="worker_done" topicId="t-b-${idx}" topicTitle="B" workerSessionId="w-b-${idx}">ok</update></desk-updates>`,
            createdAt: "2026-01-01T00:00:03.000Z",
          });
          mismatchedExpected = true;
          continue;
        }
        if (kindRoll < 0.45) {
          messages.push({
            id,
            author: "user",
            text: `user-msg-${idx}-${i}`,
            createdAt: "2026-01-01T00:00:04.000Z",
          });
        } else if (kindRoll < 0.85) {
          messages.push({
            id,
            author: "assistant",
            text: `assistant-reply-${idx}-${i}`,
            createdAt: "2026-01-01T00:00:05.000Z",
          });
        } else {
          const wId = `w-rand-${idx}-${Math.floor(rng() * 3)}`;
          messages.push({
            id,
            author: "user",
            text: `<desk-updates count="1" summary="s"><update kind="worker_done" topicId="t-rand" topicTitle="R" workerSessionId="${wId}">r</update></desk-updates>`,
            createdAt: "2026-01-01T00:00:06.000Z",
          });
        }
      }
      return { idx, messages, pairedExpected, mismatchedExpected };
    },
    ({ idx, messages, pairedExpected, mismatchedExpected }) => {
      const entries = projectTimelineEntries(messages);

      // 1. Exact message conservation & order preservation (0 dropped, 0 duplicated).
      const flattenedIds = entries.flatMap(collectEntryMessageIds);
      assert.deepEqual(
        flattenedIds,
        messages.map((m) => m.id),
        "projected timeline must conserve every input message ID in exact order",
      );

      // 2. Keys must be unique across all rendered entries.
      const keys = entries.map((e) => e.key);
      assert.equal(new Set(keys).size, keys.length, "projected entry keys must be unique");

      // 3. Adjacent matching dispatch + updates must collapse into one execution_unit.
      if (pairedExpected) {
        const merged = entries.find(
          (e) =>
            e.kind === "execution_unit" &&
            e.dispatch?.workerSessionId === `w-match-${idx}` &&
            e.updates?.items.some((u) => u.workerSessionId === `w-match-${idx}`),
        );
        assert(
          merged,
          "adjacent matching dispatch + updates must collapse into one execution_unit",
        );
      }

      // 4. Adjacent mismatched dispatch + updates must NOT falsely collapse together.
      if (mismatchedExpected) {
        const falseMerged = entries.find(
          (e) =>
            e.kind === "execution_unit" &&
            e.dispatch?.workerSessionId === `w-a-${idx}` &&
            e.updates !== null,
        );
        assert.equal(
          falseMerged,
          undefined,
          "mismatched dispatch and updates must never falsely collapse",
        );
      }
    },
  );
}

function verifyToLocalDateKey() {
  runProperty(
    "local-date-key-matches-calendar-day",
    24,
    (rng, idx) => {
      const year = 2025 + (idx % 3);
      const month = Math.floor(rng() * 12);
      const day = 1 + Math.floor(rng() * 28);
      // Bias half the trials toward UTC boundary hours (00:xx / 16:xx / 23:xx) where UTC slice diverges from local timezones.
      const boundaryHours = [0, 1, 16, 17, 23];
      const hour =
        idx % 2 === 0
          ? boundaryHours[Math.floor(rng() * boundaryHours.length)]
          : Math.floor(rng() * 24);
      const minute = Math.floor(rng() * 60);
      const second = Math.floor(rng() * 60);
      return {
        iso: new Date(Date.UTC(year, month, day, hour, minute, second)).toISOString(),
        invalid: idx % 5 === 0 ? `bad-date-${idx}-${Math.floor(rng() * 100)}` : "",
      };
    },
    ({ iso, invalid }) => {
      const parsed = new Date(iso);
      const expectedLocal = [
        String(parsed.getFullYear()),
        String(parsed.getMonth() + 1).padStart(2, "0"),
        String(parsed.getDate()).padStart(2, "0"),
      ].join("-");
      const actual = toLocalDateKey(iso);
      assert.equal(
        actual,
        expectedLocal,
        `toLocalDateKey(${iso}) must match local calendar date ${expectedLocal}, got ${actual}`,
      );
      const offsetMin = parsed.getTimezoneOffset();
      const localMinutesOfDay = parsed.getHours() * 60 + parsed.getMinutes();
      const utcDay = iso.slice(0, 10);
      if (offsetMin < 0 && localMinutesOfDay < -offsetMin) {
        assert.notEqual(
          actual,
          utcDay,
          `local early-morning ${iso} must not fall into yesterday's UTC bucket ${utcDay}`,
        );
      } else if (offsetMin > 0 && localMinutesOfDay >= 24 * 60 - offsetMin) {
        assert.notEqual(
          actual,
          utcDay,
          `local late-evening ${iso} must not fall into tomorrow's UTC bucket ${utcDay}`,
        );
      }
      if (invalid) {
        assert.equal(typeof toLocalDateKey(invalid), "string");
      }
    },
  );
}

export default function verifyWebProjectionParsersPbt() {
  verifyParsersXmlRoundtripAndFuzz();
  verifyProjectionConservationAndCollapse();
  verifyToLocalDateKey();
}
