import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { defaultSurface, thingsToTry } from "./things-to-try.js";

const nothing = { connections: [], storedKeys: [], triggers: [], sessionStarted: null };
const linear = {
  provider: "linear" as const,
  slug: "acme",
  label: "Acme",
  needsAuthorization: false,
};

describe("things to try", () => {
  it("offers Linear and GitHub, and sessions only while the feature is on", () => {
    assert.deepEqual(
      thingsToTry(nothing).map(({ key }) => key),
      ["linear", "github"],
    );
    assert.deepEqual(
      thingsToTry(
        {
          ...nothing,
          sessionStarted: false,
        },
        0,
      ).map(({ key }) => key),
      ["linear", "github", "sessions"],
    );
  });

  it("sends the reader to connect an app that is not connected", () => {
    const [surface] = thingsToTry(nothing);
    assert.deepEqual(surface?.next, { label: "Connect Linear", path: "connections" });
    assert.match(surface?.where ?? "", /not connected yet/u);
  });

  it("asks only for a connection when a comment trigger already exists", () => {
    const trigger = {
      id: "t",
      name: "review",
      enabled: true,
      event: "github.pull_request_comment_created",
      commentEvents: [
        {
          on: "github.pull_request_comment_created",
          hasReplyOutput: true,
          commentPrefix: "/paseo",
        },
      ],
    };
    const surface = thingsToTry({ ...nothing, triggers: [trigger] })[1];
    assert.deepEqual(surface?.next, { label: "Connect GitHub", path: "connections" });
    assert.doesNotMatch(surface?.where ?? "", /create a comment trigger/iu);
  });

  it("sends the reader to create a trigger when nothing enabled listens to the app", () => {
    const paused = {
      id: "t",
      name: "triage",
      event: "linear.comment_created",
      enabled: false,
      commentEvents: [{ on: "linear.comment_created", hasReplyOutput: true, commentPrefix: null }],
    };
    const [surface] = thingsToTry(
      { ...nothing, connections: [linear], triggers: [paused] },
      null,
      true,
    );
    assert.deepEqual(surface?.next, { label: "New trigger", path: "triggers/new/edit" });
    assert.match(surface?.where ?? "", /Acme is connected/u);
  });

  it("asks a member to contact an admin instead of linking to the trigger editor", () => {
    const [surface] = thingsToTry({ ...nothing, connections: [linear] });
    assert.equal(surface?.next, undefined);
    assert.match(surface?.where ?? "", /Ask an organization admin to create a trigger\./u);
  });

  it("names the workspace and the trigger once both exist, and asks for nothing more", () => {
    const github = { ...linear, provider: "github" as const };
    const trigger = {
      id: "t",
      name: "triage",
      event: "github.issue_comment_created",
      enabled: true,
      commentEvents: [
        { on: "github.issue_comment_created", hasReplyOutput: true, commentPrefix: "" },
      ],
    };
    const surface = thingsToTry({ ...nothing, connections: [github], triggers: [trigger] })[1];
    assert.equal(surface?.next, undefined);
    assert.match(surface?.where ?? "", /Comment on an issue in Acme/u);
    assert.match(surface?.where ?? "", /where triage is configured to run/u);
  });

  it("does not ask for a comment when the only enabled trigger listens for assignments", () => {
    const trigger = { id: "t", name: "on-assign", event: "linear.issue_assigned", enabled: true };
    const [surface] = thingsToTry(
      { ...nothing, connections: [linear], triggers: [trigger] },
      null,
      true,
    );
    assert.doesNotMatch(surface?.where ?? "", /Comment on an issue/u);
    assert.deepEqual(surface?.next, { label: "New trigger", path: "triggers/new/edit" });
  });

  it("requires the reply output on the trigger that listens to comments", () => {
    const triggers = [
      {
        id: "t",
        name: "triage",
        event: "linear.comment_created",
        enabled: true,
        commentEvents: [
          { on: "linear.comment_created", hasReplyOutput: false, commentPrefix: null },
        ],
      },
      { id: "assign", name: "assign", event: "linear.issue_assigned", enabled: true },
    ];
    const [surface] = thingsToTry({ ...nothing, connections: [linear], triggers });
    assert.match(surface?.where ?? "", /triage needs a reply output/u);
    assert.doesNotMatch(surface?.where ?? "", /Comment on an issue/u);
  });

  it("offers pull request prompts for a pull request comment trigger without promising a push", () => {
    const github = { ...linear, provider: "github" as const };
    const trigger = {
      id: "t",
      name: "checks",
      event: "github.pull_request_comment_created",
      enabled: true,
      commentEvents: [
        { on: "github.pull_request_comment_created", hasReplyOutput: true, commentPrefix: "" },
      ],
    };
    const surface = thingsToTry({
      ...nothing,
      connections: [github],
      triggers: [trigger],
    })[1];
    assert.match(surface?.where ?? "", /Comment on a pull request in Acme/u);
    assert.equal(surface?.examples.length, 3);
    assert.doesNotMatch(surface?.examples.map(({ prompt }) => prompt).join(" ") ?? "", /push/u);
    assert.match(
      surface?.examples.map(({ prompt }) => prompt).join(" ") ?? "",
      /checks.*cause.*proposed fix/u,
    );
  });

  it("offers issue prompts for a GitHub issue comment trigger", () => {
    const github = { ...linear, provider: "github" as const };
    const trigger = {
      id: "t",
      name: "triage",
      event: "github.issue_comment_created",
      enabled: true,
      commentEvents: [
        { on: "github.issue_comment_created", hasReplyOutput: true, commentPrefix: "" },
      ],
    };
    const surface = thingsToTry({
      ...nothing,
      connections: [github],
      triggers: [trigger],
    })[1];
    assert.match(surface?.where ?? "", /Comment on an issue in Acme/u);
    assert.equal(surface?.examples.length, 3);
    assert.doesNotMatch(
      surface?.examples.map(({ prompt }) => prompt).join(" ") ?? "",
      /pull request/u,
    );
  });

  it("does not count a GitHub notification trigger as listening to repository comments", () => {
    const github = { ...linear, provider: "github" as const };
    const inbox = { id: "t", name: "inbox", event: "github.notification", enabled: true };
    const surface = thingsToTry(
      { ...nothing, connections: [github], triggers: [inbox] },
      null,
      true,
    )[1];
    assert.deepEqual(surface?.next, { label: "New trigger", path: "triggers/new/edit" });
  });

  it("points a session at a profile first, then at a new session", () => {
    assert.deepEqual(thingsToTry({ ...nothing, sessionStarted: false }, 0, true)[2]?.next, {
      label: "Create a profile",
      path: "sessions/profiles",
    });
    assert.deepEqual(thingsToTry({ ...nothing, sessionStarted: false }, 2)[2]?.next, {
      label: "New session",
      path: "sessions/new",
    });
  });

  it("gives every surface three prompts that need nothing filled in", () => {
    for (const surface of thingsToTry({ ...nothing, sessionStarted: false }, 1)) {
      assert.equal(surface.examples.length, 3);
      for (const { prompt } of surface.examples) assert.doesNotMatch(prompt, /[<>{}[\]]/u);
    }
  });
});

describe("default surface", () => {
  it("is the first surface when nothing is connected", () => {
    assert.equal(defaultSurface(thingsToTry(nothing))?.key, "linear");
  });

  it("skips an app that is not connected for one that is", () => {
    const github = { ...linear, provider: "github" as const };
    const surfaces = thingsToTry({ ...nothing, connections: [github] });
    assert.equal(defaultSurface(surfaces)?.key, "github");
  });

  it("skips an app that needs authorization for one that does not", () => {
    const expired = { ...linear, needsAuthorization: true };
    const github = { ...linear, provider: "github" as const };
    const surfaces = thingsToTry({ ...nothing, connections: [expired, github] });
    assert.equal(defaultSurface(surfaces)?.key, "github");
  });

  it("opens on Sessions while its profile is missing and the apps are not connected", () => {
    const surfaces = thingsToTry({ ...nothing, sessionStarted: false }, 0, true);
    assert.equal(defaultSurface(surfaces)?.key, "sessions");
  });

  it("does not open on Sessions while profiles load or a member cannot make one", () => {
    const github = { ...linear, provider: "github" as const };
    for (const profiles of ["checking", "unavailable", 0] as const) {
      const surfaces = thingsToTry(
        { ...nothing, connections: [github], sessionStarted: false },
        profiles,
        false,
      );
      const sessions = surfaces.find(({ key }) => key === "sessions");
      assert.equal(sessions?.readiness, "blocked");
      assert.equal(defaultSurface(surfaces)?.key, "github");
    }
  });

  it("prefers Sessions with an active profile over an app that still needs a trigger", () => {
    const github = { ...linear, provider: "github" as const };
    const surfaces = thingsToTry({ ...nothing, connections: [github], sessionStarted: false }, 1);
    assert.equal(defaultSurface(surfaces)?.key, "sessions");
  });

  it("has nothing to open on without surfaces", () => {
    assert.equal(defaultSurface([]), undefined);
  });
});
