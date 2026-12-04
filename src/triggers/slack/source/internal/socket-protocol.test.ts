import { expect, it } from "vitest";
import {
  parseSlackSocketFrame,
  slackSocketAck,
  slackSocketFrame,
  SlackSocketEnvelopeSchema,
  SlackSocketHelloSchema,
  SlackSocketDisconnectSchema,
  SlackSocketOpenResponseSchema,
} from "./socket-protocol.js";

it("decodes each WebSocket raw data form and rejects invalid JSON", () => {
  const bytes = Buffer.from('{"value":1}');
  const arrayBuffer = Uint8Array.from(bytes).buffer;
  expect(slackSocketFrame([bytes.subarray(0, 3), bytes.subarray(3)])).toEqual(bytes);
  expect(parseSlackSocketFrame(arrayBuffer)).toEqual({ value: 1 });
  expect(parseSlackSocketFrame(bytes)).toEqual({ value: 1 });
  expect(parseSlackSocketFrame(Buffer.from("{"))).toBeUndefined();
});

it("encodes acknowledgements safely", () => {
  expect(JSON.parse(slackSocketAck('id"\\'))).toEqual({ envelope_id: 'id"\\' });
});

it("bounds envelope identifiers and types", () => {
  const envelope = { type: "events_api", envelope_id: "x".repeat(255), payload: {} };
  expect(SlackSocketEnvelopeSchema.safeParse(envelope).success).toBe(true);
  expect(SlackSocketEnvelopeSchema.safeParse({ ...envelope, envelope_id: "" }).success).toBe(false);
  expect(
    SlackSocketEnvelopeSchema.safeParse({ ...envelope, envelope_id: "x".repeat(256) }).success,
  ).toBe(false);
  expect(SlackSocketEnvelopeSchema.safeParse({ ...envelope, type: "x".repeat(256) }).success).toBe(
    false,
  );
});

it("validates hello, disconnect and connection responses", () => {
  expect(
    SlackSocketHelloSchema.safeParse({ type: "hello", connection_info: { app_id: "A" } }).success,
  ).toBe(true);
  expect(
    SlackSocketHelloSchema.safeParse({ type: "hello", connection_info: { app_id: "" } }).success,
  ).toBe(false);
  expect(
    SlackSocketDisconnectSchema.safeParse({ type: "disconnect", reason: "warning" }).success,
  ).toBe(true);
  expect(
    SlackSocketDisconnectSchema.safeParse({ type: "disconnect", reason: "unknown" }).success,
  ).toBe(false);
  expect(SlackSocketOpenResponseSchema.safeParse({ ok: true, url: "not a url" }).success).toBe(
    false,
  );
});
