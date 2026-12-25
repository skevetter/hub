import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { Octokit } from "octokit";
import { createTestDatabase } from "../../db/test-utils/embedded.js";
import { insertReceipt } from "../../db/test-utils/seed-run.js";
import type { Database, DurableProviderEvent } from "../../db/types.js";
import { createActiveProjectConfiguration } from "../../test-utils/project-configuration.js";
import { createDurableWorkflowHandler } from "../../workflows/engine.js";
import type { GitHubReactionClient } from "./provider.js";
import { createGitHubReactionClient, createGitHubTriggerProvider } from "./provider.js";
import type { GitHubWorkflowRunClient } from "./workflow-run.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import type { GitHubAuth } from "../../auth/github.js";
import { isAcceptedTriggerProviderMatch } from "../index.js";
import {
  createUnlimitedEntitlementsService,
  unlimitedEntitlementsFor,
} from "../../entitlements/test-utils.js";
import { notifyAgentExecutionCompleted } from "../lifecycle.js";
import {
  seedTerminalNotification,
  TERMINAL_TEST_ORG,
} from "../../db/test-utils/terminal-notification.js";

describe("GitHub Phase 1 trigger provider", () => {
  it("retries reaction cleanup before posting an execution-limit notice", async () => {
    const { project, revision, store } = await activeConfiguration();
    let deletions = 0;
    let comments = 0;
    class RecoveringReactions extends TestReactions {
      override async deleteReaction(input: Parameters<GitHubReactionClient["deleteReaction"]>[0]) {
        deletions += 1;
        if (deletions === 1) throw new Error("GitHub temporarily unavailable");
        await super.deleteReaction(input);
      }
    }
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: () => store,
      reactions: new RecoveringReactions(),
      billingUrlForOrganization: async () => "https://example.com/billing",
      comments: {
        createCommitComment: async () => ({ id: 0 }),
        findIssueCommentByMarker: async () => undefined,
        createIssueComment: async () => {
          comments += 1;
          return { id: 1 };
        },
      },
    });
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const deliver = () =>
      provider.onAgentExecutionFailed!(
        match.triggerContext,
        match.outputContext,
        JSON.stringify({
          error: "entitlement_denied",
          entitlement: "executions.monthly",
          kind: "meter",
          limit: 50,
          current: 50,
        }),
        { reactionId: 1 },
      );
    await assert.rejects(deliver, /GitHub temporarily unavailable/);
    assert.equal(comments, 0);
    assert.equal(await deliver(), null);
    assert.equal(comments, 1);
    assert.equal(deletions, 2);
  });

  it("comments with the monthly execution denial on the issue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-28T23:00:00Z"));
    try {
      const { project, revision, store } = await activeConfiguration();
      const reactions = new TestReactions();
      const comments: Array<{
        installationId: number;
        owner: string;
        repo: string;
        issueNumber: number;
        body: string;
      }> = [];
      const provider = createGitHubTriggerProvider({
        configurationStoreForProject: () => store,
        reactions,
        billingUrlForOrganization: async () => "https://hub.paseo.sh/o/acme/settings/billing",
        comments: {
          createCommitComment: async () => ({ id: 0 }),
          findIssueCommentByMarker: async () => undefined,
          createIssueComment: async (input) => {
            comments.push(input);
            return { id: 1 };
          },
        },
      });
      const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
      if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
      const reactionState =
        (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;
      await provider.onAgentExecutionFailed?.(
        match.triggerContext,
        match.outputContext,
        JSON.stringify({
          error: "entitlement_denied",
          entitlement: "executions.monthly",
          kind: "meter",
          limit: 50,
          current: 236,
        }),
        reactionState,
      );
      const marker = "\n\n<!-- paseo-notice:execution-limit:github%2Ddelivery%2D1:211 -->";
      const [comment] = comments;
      assert.equal(comments.length, 1);
      assert.ok(comment);
      const { body, ...target } = comment;
      assert.deepEqual(target, {
        installationId: 42,
        owner: "boudra",
        repo: "faro",
        issueNumber: 211,
      });
      assert.ok(body.endsWith(marker));
      assert.equal(
        body.slice(0, -marker.length),
        "This org has used its 50 free runs for September. Runs reset on October 1, or upgrade to Pro under Billing: https://hub.paseo.sh/o/acme/settings/billing",
      );
      assert.deepEqual(
        reactions.created.map((call) => call.content),
        ["eyes"],
      );
      assert.deepEqual(
        reactions.deleted.map((call) => call.reactionId),
        [1],
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps the issue conversation identity stable across comments", async () => {
    const { project, revision, store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());
    const first = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    const next = (
      await provider.match(
        external(project.id, revision.id, createEvent({ body: "another @paseo request" })),
      )
    )[0];
    if (!isAcceptedTriggerProviderMatch(first) || !isAcceptedTriggerProviderMatch(next))
      throw new Error("expected accepted matches");
    assert.equal(first.conversation?.key, JSON.stringify(["github", 7, 211]));
    assert.equal(next.conversation?.key, first.conversation?.key);
  });

  it("normalizes typed inputs identically at the provider boundary", async () => {
    const { project, revision, store } = await activeConfiguration(inputConfiguration());
    const provider = createProvider(store, new TestReactions());

    const match = (
      await provider.match(
        external(
          project.id,
          revision.id,
          createEvent({ body: "@paseo repo=hub agent=opus investigate" }),
        ),
      )
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.deepEqual(match.invocation, {
      status: "accepted",
      prompt: "@paseo repo=hub agent=opus investigate",
      inputs: { repo: "hub", agent: "opus" },
    });
  });

  it("parses typed inputs after a matched contains marker in leading prose", async () => {
    const { project, revision, store } = await activeConfiguration(inputConfiguration());
    const provider = createProvider(store, new TestReactions());

    const match = (
      await provider.match(
        external(
          project.id,
          revision.id,
          createEvent({ body: "please @paseo repo=hub agent=opus investigate" }),
        ),
      )
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.deepEqual(match.invocation, {
      status: "accepted",
      prompt: "please @paseo repo=hub agent=opus investigate",
      inputs: { repo: "hub", agent: "opus" },
    });
  });

  it("preserves the complete comment when the marker is last", async () => {
    const { project, revision, store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());
    const prompt = "Do the whole thing first @paseo";

    const match = (
      await provider.match(external(project.id, revision.id, createEvent({ body: prompt })))
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.invocation.prompt, prompt);
  });

  it("matches a literal one-step prompt only after the security filters pass", async () => {
    const { project, revision, store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createProvider(store, reactions);
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.configurationRevisionId, revision.id);
    assert.equal(reactions.created.length, 0);

    const wrongActor = await provider.match(
      external(project.id, revision.id, createEvent({ actor: "untrusted" })),
    );
    assert.equal(wrongActor, "trigger_filters_rejected");
  });

  it("routes a semantic trigger from the legacy GitHub webhook source", async () => {
    const configuration = githubConfiguration();
    const trigger = configuration.triggers[0]!;
    configuration.triggers = [
      {
        ...trigger,
        on: "github.issue_created",
      },
    ];
    const { project, revision, store } = await activeConfiguration(configuration);
    const provider = createProvider(store, new TestReactions());
    const event: NormalizedGitHubEvent = {
      ...createEvent(),
      type: "issues",
      payload: {
        action: "opened",
        issue: {
          number: 211,
          title: "smoke",
          body: "issue body @paseo",
          user: { login: "issue-author" },
        },
        sender: { login: "boudra" },
      },
    };

    const matches = await provider.match(external(project.id, revision.id, event));
    assert.equal(typeof matches === "string" ? 0 : matches.length, 1);
  });

  it.each([
    ["issues", "opened", "github.issue_created", 211],
    ["issues", "labeled", "github.issue_label_added", 211],
    ["pull_request", "opened", "github.pull_request_created", 312],
    ["pull_request", "ready_for_review", "github.pull_request_ready_for_review", 312],
    ["pull_request", "labeled", "github.pull_request_label_added", 312],
  ] as const)("derives an item reaction target for %s %s", async (type, action, source, number) => {
    const configuration = githubConfiguration();
    configuration.triggers[0] = { ...configuration.triggers[0]!, on: source };
    const { project, revision, store } = await activeConfiguration(configuration);
    const provider = createProvider(store, new TestReactions());
    const matches = await provider.match(
      external(project.id, revision.id, createItemEvent(type, action, number)),
    );
    if (typeof matches === "string") throw new Error("expected item match");

    assert.deepEqual(matches[0]?.triggerContext.reactionSubject, {
      kind: "item",
      issueNumber: number,
    });
  });

  it("passes the ready event head and draft status into the reviewer context", async () => {
    const configuration = githubConfiguration();
    configuration.triggers[0] = {
      ...configuration.triggers[0]!,
      on: "github.pull_request_ready_for_review",
    };
    const { project, revision, store } = await activeConfiguration(configuration);
    const provider = createProvider(store, new TestReactions());
    const event = createItemEvent("pull_request", "ready_for_review", 312);
    event.payload["pull_request"] = {
      body: "Review @paseo",
      number: 312,
      draft: false,
      head: { sha: "event-head", ref: "topic" },
    };
    const matches = await provider.match(external(project.id, revision.id, event));
    if (typeof matches === "string") throw new Error("expected ready match");
    const context = await provider.materializeContext!({
      executionId: "ready-context",
      organizationId: "org_1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111111",
      triggerContext: matches[0]!.triggerContext,
    });
    assert.deepEqual(Reflect.get(Reflect.get(context!, "github"), "pull_request"), {
      draft: false,
      head_sha: "event-head",
    });
  });

  it.each([
    ["completed", "+1"],
    ["failed", "-1"],
  ] as const)(
    "replaces an item acceptance reaction with %s terminal reaction",
    async (terminal, content) => {
      const configuration = githubConfiguration();
      configuration.triggers[0] = {
        ...configuration.triggers[0]!,
        on: "github.pull_request_created",
      };
      const { project, revision, store } = await activeConfiguration(configuration);
      const reactions = new TestReactions();
      const provider = createProvider(store, reactions);
      const matches = await provider.match(
        external(project.id, revision.id, createItemEvent("pull_request", "opened", 312)),
      );
      if (typeof matches === "string") throw new Error("expected pull request match");
      const match = matches[0]!;
      const reactionState =
        (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;

      if (terminal === "completed") {
        await provider.onAgentExecutionCompleted?.(
          match.triggerContext,
          match.outputContext,
          { status: "succeeded" },
          reactionState,
        );
      } else {
        await provider.onAgentExecutionFailed?.(
          match.triggerContext,
          match.outputContext,
          "boom",
          reactionState,
        );
      }

      assert.deepEqual(
        reactions.created.map((call) => call.content),
        ["eyes", content],
      );
      assert.deepEqual(reactions.deleted, [
        {
          installationId: 42,
          repo: "boudra/faro",
          subject: { kind: "item", issueNumber: 312 },
          reactionId: 1,
        },
      ]);
    },
  );

  it("uses the issue reactions endpoint for item create and delete", async () => {
    const calls: Array<{
      url: string;
      method: string;
      body: string | undefined;
    }> = [];
    const octokit = new Octokit({
      request: {
        fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
          calls.push({
            url: requestUrl(url),
            method: init?.method ?? "GET",
            body: typeof init?.body === "string" ? init.body : undefined,
          });
          return new Response(JSON.stringify({ id: 99 }), {
            headers: { "content-type": "application/json" },
          });
        },
      },
    });
    const auth = {
      createInstallationOctokit: async () => octokit,
    } satisfies Pick<GitHubAuth, "createInstallationOctokit">;
    const reactions = createGitHubReactionClient(auth);
    const subject = { kind: "item" as const, issueNumber: 312 };

    await reactions.createReaction({
      installationId: 42,
      repo: "owner/repository",
      subject,
      content: "eyes",
    });
    await reactions.deleteReaction({
      installationId: 42,
      repo: "owner/repository",
      subject,
      reactionId: 99,
    });

    assert.deepEqual(calls, [
      {
        url: "https://api.github.com/repos/owner/repository/issues/312/reactions",
        method: "POST",
        body: '{"content":"eyes"}',
      },
      {
        url: "https://api.github.com/repos/owner/repository/issues/312/reactions/99",
        method: "DELETE",
        body: undefined,
      },
    ]);
  });

  describe.each([
    { kind: "item", issueNumber: 312 },
    { kind: "issue_comment", commentId: 123 },
    { kind: "pull_request_review_comment", commentId: 456 },
  ] as const)("gone reaction target: $kind", (subject) => {
    it.each(["create", "delete"] as const)("settles %s for 404 and 410", async (operation) => {
      for (const status of [404, 410]) {
        const octokit = new Octokit({
          request: {
            fetch: async () => Response.json({ message: "unavailable" }, { status }),
          },
        });
        const reactions = createGitHubReactionClient({
          createInstallationOctokit: async () => octokit,
        });
        const target = {
          installationId: 42,
          repo: "owner/repository",
          subject,
        };
        if (operation === "create") {
          assert.equal(await reactions.createReaction({ ...target, content: "+1" }), null);
        } else {
          await reactions.deleteReaction({ ...target, reactionId: 99 });
        }
      }
    });
  });

  it.each([403, 422])("does not swallow reaction failures with status %i", async (status) => {
    const octokit = new Octokit({
      request: {
        fetch: async () => Response.json({ message: "unavailable" }, { status }),
      },
    });
    const reactions = createGitHubReactionClient({
      createInstallationOctokit: async () => octokit,
    });
    const target = {
      installationId: 42,
      repo: "owner/repository",
      subject: { kind: "issue_comment" as const, commentId: 123 },
    };
    await assert.rejects(() => reactions.createReaction({ ...target, content: "+1" }), { status });
    await assert.rejects(() => reactions.deleteReaction({ ...target, reactionId: 99 }), { status });
  });

  it("settles a workflow terminal notification without retrying a gone reaction target", async () => {
    let now = new Date("2026-08-05T12:00:00Z");
    const database = await createTestDatabase({ organizationIds: [TERMINAL_TEST_ORG] });
    const id = await seedTerminalNotification(database, now);
    let requests = 0;
    const octokit = new Octokit({
      request: {
        fetch: async () => {
          requests += 1;
          return Response.json({ message: "gone" }, { status: 410 });
        },
      },
    });
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: () => {
        throw new Error("not used");
      },
      reactions: createGitHubReactionClient({ createInstallationOctokit: async () => octokit }),
    });
    const context = {
      provider: "github" as const,
      organizationId: TERMINAL_TEST_ORG,
      target: { installationId: 42, repository: "owner/repository" },
      reactionSubject: { kind: "issue_comment" as const, commentId: 123 },
      event: {
        github: {
          delivery_id: "test",
          event_name: "issue_comment",
          received_at: now.toISOString(),
          repository: { full_name: "owner/repository" },
          item: null,
          pull_request: null,
        },
      },
    };
    const { engine } = createDurableWorkflowHandler({
      database,
      entitlements: createUnlimitedEntitlementsService(),
      providers: [],
      now: () => now,
      onWorkflowRunTerminal: () =>
        notifyAgentExecutionCompleted({
          provider,
          triggerContext: context,
          outputContext: context,
          result: { status: "succeeded" },
        }),
    });
    try {
      await engine.processAvailable();
      await vi.waitFor(
        async () => {
          const run = await database.findTriggerRunById(id);
          assert.ok(run?.outcome === "accepted");
          assert.ok(run.terminalNotificationDeliveredAt);
          assert.equal(run.terminalNotificationAbandonedAt, null);
          assert.equal(run.terminalNotificationAttempts, 1);
        },
        { timeout: 5_000 },
      );
      now = new Date(now.getTime() + 3_600_000);
      await engine.processAvailable();
      assert.equal(requests, 1);
    } finally {
      await engine.stop();
    }
  });

  it("starts a run for a diff comment and puts its location in context", async () => {
    const base = githubConfiguration();
    const [trigger] = base.triggers;
    assert.ok(trigger);
    const { project, revision, store } = await activeConfiguration({
      ...base,
      triggers: [
        {
          ...trigger,
          on: "github.pull_request_review_comment_created",
          filters: { repo: "boudra/faro", contains: "one", from_users: ["*"] },
        },
      ],
    });
    const provider = createProvider(store, new TestReactions());
    const delivery: NormalizedGitHubEvent = {
      ...createEvent(),
      type: "pull_request_review_comment",
      payload: {
        action: "created",
        sender: { login: "reviewer" },
        pull_request: { number: 7, user: { login: "boudra" }, head: { sha: "abc123" } },
        comment: { id: 9, body: "Off by one", path: "src/a.ts", line: 12, diff_hunk: "@@" },
      },
    };
    const match = (await provider.match(external(project.id, revision.id, delivery)))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.invocation.prompt, "Off by one");
    assert.equal(match.triggerContext.event.github.review_comment?.path, "src/a.ts");
    assert.equal(match.triggerContext.event.github.review_comment?.line, 12);
    assert.equal(match.triggerContext.event.github.item?.number, 7);
  });

  it("exposes safe issue and pull-request item context without the raw webhook", async () => {
    const { project, revision, store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());
    const issueMatch = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(issueMatch)) throw new Error("expected issue match");
    const issueContext = await provider.materializeContext?.({
      executionId: "github-issue-context",
      organizationId: "org_1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111111",
      triggerContext: issueMatch.triggerContext,
    });
    assert.deepEqual(issueContext, {
      github: {
        delivery_id: "github-delivery-1",
        event_name: "issue_comment",
        pull_request: null,
        repository: { full_name: "boudra/faro" },
        received_at: "2026-05-19T00:00:00.000Z",
        item: {
          type: "issue",
          number: 211,
          title: "smoke",
          body: "issue body",
          url: "https://github.com/boudra/faro/issues/211",
          author: { login: "issue-author" },
        },
      },
    });
    assert.equal(JSON.stringify(issueContext).includes("installation"), false);
    assert.equal(JSON.stringify(issueContext).includes("comment-credential"), false);

    const prMatch = (
      await provider.match(external(project.id, revision.id, createEvent({ pullRequest: true })))
    )[0];
    if (!isAcceptedTriggerProviderMatch(prMatch)) throw new Error("expected pull request match");
    const prContext = await provider.materializeContext?.({
      executionId: "github-pr-context",
      organizationId: "org_1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111112",
      triggerContext: prMatch.triggerContext,
    });
    assert.equal(
      Reflect.get(Reflect.get(Reflect.get(prContext!, "github"), "item"), "type"),
      "pull_request",
    );
  });

  it("does not materialize a GitHub credential for a GitHub trigger", async () => {
    const { store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());

    assert.equal("materializeLaunch" in provider, false);
  });

  it("preserves lifecycle reactions and reply-capability configuration", async () => {
    const { project, revision, store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createProvider(store, reactions);
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const reactionState =
      (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;
    await provider.onAgentExecutionCompleted?.(
      match.triggerContext,
      match.outputContext,
      { status: "succeeded" },
      reactionState,
    );
    assert.deepEqual(
      reactions.created.map((call) => call.content),
      ["eyes", "+1"],
    );
  });

  it("does not post the dispatch reaction twice when reaction state is present", async () => {
    const { project, revision, store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createProvider(store, reactions);
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    const state = await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext);
    assert.ok(state);
    const repeated = await provider.onDispatchAccepted?.(
      match.triggerContext,
      match.outputContext,
      state,
    );

    assert.deepEqual(repeated, state);
    assert.deepEqual(
      reactions.created.map((call) => call.content),
      ["eyes"],
    );
    assert.deepEqual(reactions.deleted, []);
  });

  it("replaces GitHub in-progress reactions on terminal failure at the event target", async () => {
    const { project, revision, store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createProvider(store, reactions);
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    const reactionState =
      (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;
    await provider.onAgentExecutionFailed?.(
      match.triggerContext,
      match.outputContext,
      "boom",
      reactionState,
    );

    assert.deepEqual(
      reactions.created.map((call) => call.content),
      ["eyes", "-1"],
    );
    assert.deepEqual(
      reactions.deleted.map((call) => call.reactionId),
      [1],
    );
    assert.deepEqual(reactions.deleted[0], {
      installationId: 42,
      repo: "boudra/faro",
      subject: { kind: "issue_comment", commentId: 123 },
      reactionId: 1,
    });
  });

  it.each([false, true])(
    "deduplicates durable GitHub dispatch (ready transition=%s)",
    async (ready) => {
      const database = await createTestDatabase();
      const configuration = githubConfiguration();
      configuration.triggers[0] = {
        ...configuration.triggers[0]!,
        on: "github.pull_request_ready_for_review",
      };
      const { project, revision, store } = ready
        ? await createActiveProjectConfiguration(database, configuration)
        : await activeFanoutConfiguration(database);
      const event = ready
        ? createItemEvent("pull_request", "ready_for_review", 312)
        : createEvent();
      const provider = createProvider(store, new TestReactions());
      const matches = await provider.match(external(project.id, revision.id, event));
      if (typeof matches === "string") throw new Error("expected matches");
      assert.deepEqual(
        matches.map((match) => match.triggerName),
        ready ? ["github-mention"] : ["github-mention", "github-mention-secondary"],
      );

      let dispatches = 0;
      const { handler, engine } = createDurableWorkflowHandler({
        database,
        entitlements: unlimitedEntitlementsFor(database),
        providers: [provider],
        dispatchLaunchMachineIntent: async (intent) => {
          dispatches += 1;
          if (intent.workflowStepRunId === undefined) throw new Error("workflow step is required");
          const execution = await database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId,
          );
          if (execution === undefined) throw new Error("workflow execution was not persisted");
          return {
            execution,
          };
        },
      });
      const receiptId = "5b1d7c2e-9a40-4f6b-8c3d-2e1f0a9b8c7d";
      await insertReceipt(database, {
        id: receiptId,
        organizationId: "org_1",
        provider: "github",
      });
      const trigger = {
        providerEventReceiptId: receiptId,
        organizationId: "org_1",
        projectId: project.id,
        configurationRevisionId: revision.id,
        source: ready ? "github.pull_request" : "github.issue_comment",
        deliveryId: "github-fanout-delivery",
        receivedAt: new Date(),
        payload: event,
        connectionId: null,
        resourceId: null,
      } satisfies DurableProviderEvent;

      await handler(trigger);
      await handler(trigger);
      await engine.processAvailable();

      const runs = await database.findTriggerRunsByProviderEventReceiptId(
        trigger.providerEventReceiptId,
      );
      assert.equal(runs.length, ready ? 1 : 2);
      assert.equal(dispatches, ready ? 1 : 2);
      assert.equal(
        new Set(
          await Promise.all(
            runs.map(async (run) => {
              const step = await database.findWorkflowStepRunByTriggerRun(run.id);
              assert.ok(step);
              const execution = await database.findAgentExecutionByWorkflowStepRunId(step.id);
              assert.ok(execution);
              return execution.id;
            }),
          ),
        ).size,
        ready ? 1 : 2,
      );
    },
  );
});

function workflowRunConfiguration(): ReturnType<typeof githubConfiguration> {
  const base = githubConfiguration();
  const [trigger] = base.triggers;
  assert.ok(trigger);
  return {
    ...base,
    triggers: [
      {
        ...trigger,
        on: "github.workflow_run_completed",
        filters: Object.assign(
          { repo: "boudra/faro", contains: "", from_users: ["boudra"] },
          {
            conclusions: ["failure"],
          },
        ),
      },
    ],
  };
}

function workflowRunEvent(): NormalizedGitHubEvent {
  return {
    id: "github-delivery-ci",
    type: "workflow_run",
    repo: "boudra/faro",
    repositoryId: 7,
    installationId: 42,
    createdAt: "2026-05-19T00:00:00.000Z",
    payload: {
      action: "completed",
      sender: { login: "boudra" },
      workflow_run: {
        id: 10,
        name: "CI",
        workflow_id: 20,
        run_number: 7,
        run_attempt: 1,
        event: "pull_request",
        conclusion: "failure",
        head_branch: "fix",
        head_sha: "abc123",
        html_url: "https://github.com/boudra/faro/actions/runs/10",
        head_repository: { id: 7 },
        pull_requests: [{ number: 211 }],
      },
    },
  };
}

describe("GitHub workflow run triggers", () => {
  async function matchWith(client: GitHubWorkflowRunClient, includeLogs = false) {
    const configuration = workflowRunConfiguration();
    const [trigger] = configuration.triggers;
    if (includeLogs) Object.assign(trigger?.filters ?? {}, { include_failed_logs: true });
    const { project, revision, store } = await activeConfiguration(configuration);
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: () => store,
      reactions: new TestReactions(),
      workflowRuns: client,
    });
    return provider.match(external(project.id, revision.id, workflowRunEvent()));
  }

  it("starts a run with the branch, commit and failing jobs in context", async () => {
    const job = { name: "test", conclusion: "failure", url: null, failed_steps: ["vitest"] };
    const result = await matchWith({
      countConsecutiveFailures: async () => 1,
      listFailedJobs: async () => [job],
    });
    if (typeof result === "string") throw new Error(result);
    const [match] = result;
    assert.ok(match);
    assert.equal(match.conversation?.label, "boudra/faro#211");
    assert.deepEqual(match.triggerContext.event.github.workflow_run, {
      id: 10,
      name: "CI",
      attempt: 1,
      event: "pull_request",
      conclusion: "failure",
      branch: "fix",
      head_sha: "abc123",
      url: "https://github.com/boudra/faro/actions/runs/10",
      consecutive_failures: 1,
      failed_jobs: [job],
      fork: false,
    });
  });

  it.each([true, false])("comments on an unfinished run only if asked: %s", async (asks) => {
    const configuration = workflowRunConfiguration();
    const [trigger] = configuration.triggers;
    if (asks) Object.assign(trigger?.filters ?? {}, { report_on_failure: true });
    const { project, revision, store } = await activeConfiguration(configuration);
    const bodies: string[] = [];
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: () => store,
      reactions: new TestReactions(),
      workflowRuns: {
        countConsecutiveFailures: async () => 1,
        listFailedJobs: async () => [],
      },
      comments: {
        findIssueCommentByMarker: async () => undefined,
        createCommitComment: async () => ({ id: 0 }),
        createIssueComment: async ({ body }) => {
          bodies.push(body);
          return { id: 1 };
        },
      },
    });
    const result = await provider.match(external(project.id, revision.id, workflowRunEvent()));
    assert(typeof result !== "string");
    const [match] = result;
    assert.ok(match);

    await provider.onFailedRunReport?.(match.triggerContext, {
      triggerRunId: "run-1",
      reason: "step_hard_timeout",
      report: "add() returns 2.",
    });

    assert.equal(bodies.length, asks ? 1 : 0);
  });

  it.each([true, false])("gives a trigger the job logs only if it asks: %s", async (asks) => {
    const job = { name: "test", conclusion: "failure", url: null, failed_steps: [] };
    const requested: boolean[] = [];
    const result = await matchWith(
      {
        countConsecutiveFailures: async () => 1,
        listFailedJobs: async ({ logs }) => {
          requested.push(logs);
          return [{ ...job, log_tail: "boom" }];
        },
      },
      asks,
    );
    assert(typeof result !== "string");
    const [match] = result;
    assert.deepEqual(requested, [asks]);
    assert.deepEqual(match?.triggerContext.event.github.workflow_run?.failed_jobs, [
      asks ? { ...job, log_tail: "boom" } : job,
    ]);
  });

  it("rejects the run and names the limit once a branch has failed too many times", async () => {
    const result = await matchWith({
      countConsecutiveFailures: async () => 4,
      listFailedJobs: async () => {
        throw new Error("a rejected run reads no jobs");
      },
    });
    assert(typeof result !== "string");
    const [match] = result;
    assert(match !== undefined && match.invocation.status === "rejected");
    assert.deepEqual(match.invocation.rejection, {
      code: "consecutive_failures",
      limit: 3,
    });
    assert.match(match.invocation.reason, /more than 3 times in a row/u);
  });

  it("starts nothing when the App cannot read Actions", async () => {
    const denied = Object.assign(new Error("Resource not accessible by integration"), {
      status: 403,
    });
    const result = await matchWith({
      countConsecutiveFailures: () => Promise.reject(denied),
      listFailedJobs: async () => [],
    });
    assert.equal(result, "configuration_unavailable");
  });
});

function createProvider(
  store: Awaited<ReturnType<typeof activeConfiguration>>["store"],
  reactions: TestReactions,
) {
  return createGitHubTriggerProvider({
    configurationStoreForProject: () => store,
    reactions,
  });
}

async function activeConfiguration(rawConfiguration = githubConfiguration()) {
  return createActiveProjectConfiguration(await createTestDatabase(), rawConfiguration);
}

function inputConfiguration() {
  const base = githubConfiguration();
  const trigger = base.triggers[0]!;
  return {
    ...base,
    triggers: [
      {
        ...trigger,
        inputs: {
          repo: { type: "string", choices: ["paseo", "hub"] },
          agent: { type: "string", default: "codex", choices: ["codex", "opus"] },
        },
        filters: { ...trigger.filters, inputs: { repo: "hub" } },
        steps: [
          {
            ...trigger.steps[0]!,
            agent: { provider: "codex", mode: "bypassPermissions" },
            prompt: [{ text: "Request: ${{ paseo.prompt }}" }],
          },
        ],
      },
    ],
  };
}

async function activeFanoutConfiguration(database: Database) {
  const configuration = githubConfiguration();
  const first = configuration.triggers[0]!;
  configuration.triggers.push({
    ...first,
    name: "github-mention-secondary",
    steps: [{ ...first.steps[0]!, id: "github-step-secondary" }],
  });
  return createActiveProjectConfiguration(database, configuration);
}

function githubConfiguration() {
  return {
    environments: [
      {
        name: "github-runner",
        kind: "daemon",
        daemon: "mob-hetzner",
        cwd: "/repo",
      },
    ],
    triggers: [
      {
        name: "github-mention",
        on: "github.issue_comment",
        max_runtime: "2h",
        filters: { repo: "boudra/faro", contains: "@paseo", from_users: ["boudra"] },
        steps: [
          {
            id: "github-step",
            environment: "github-runner",
            max_runtime: "1h",
            idle_timeout: "5m",
            agent: { provider: "claude/opus", mode: "bypassPermissions" },
            prompt: [{ text: "Handle the GitHub issue comment." }],
            allow_outputs: [{ type: "github.reply" }],
            auto_archive: true,
          },
        ],
      },
    ],
  };
}

function external(
  projectId: string,
  configurationRevisionId: string,
  payload: NormalizedGitHubEvent,
) {
  return {
    providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
    organizationId: "org_1",
    projectId,
    configurationRevisionId,
    source: `github.${payload.type}`,
    deliveryId: payload.id,
    receivedAt: new Date(),
    payload,
  };
}

function createEvent(
  overrides: { actor?: string; body?: string; pullRequest?: boolean } = {},
): NormalizedGitHubEvent {
  const actor = overrides.actor ?? "boudra";
  return {
    id: "github-delivery-1",
    type: "issue_comment",
    repo: "boudra/faro",
    repositoryId: 7,
    installationId: 42,
    payload: {
      issue: {
        number: 211,
        title: "smoke",
        body: "issue body",
        html_url: "https://github.com/boudra/faro/issues/211",
        user: { login: "issue-author" },
        ...(overrides.pullRequest === true ? { pull_request: {} } : {}),
      },
      comment: {
        id: 123,
        body: overrides.body ?? "hello @paseo",
        html_url: "https://github.com/boudra/faro/issues/211#issuecomment-123",
        user: { login: actor },
        credential: "comment-credential",
      },
      sender: { login: actor },
    },
    createdAt: "2026-05-19T00:00:00.000Z",
  };
}

function createItemEvent(
  type: "issues" | "pull_request",
  action: "opened" | "labeled" | "ready_for_review",
  number: number,
): NormalizedGitHubEvent {
  return {
    id: `github-${type}-${action}`,
    type,
    repo: "boudra/faro",
    repositoryId: 7,
    installationId: 42,
    payload:
      type === "issues"
        ? {
            action,
            issue: { number, title: "smoke", body: "issue body @paseo", user: { login: "boudra" } },
            sender: { login: "boudra" },
          }
        : {
            action,
            pull_request: {
              number,
              title: "smoke",
              body: "pull request body @paseo",
              user: { login: "boudra" },
            },
            sender: { login: "boudra" },
          },
    createdAt: "2026-05-19T00:00:00.000Z",
  };
}

function requestUrl(url: RequestInfo | URL): string {
  if (typeof url === "string") return url;
  if (url instanceof URL) return url.href;
  return url.url;
}

class TestReactions implements GitHubReactionClient {
  readonly created: Array<{ content: string }> = [];
  readonly deleted: Array<Parameters<GitHubReactionClient["deleteReaction"]>[0]> = [];

  async createReaction(input: Parameters<GitHubReactionClient["createReaction"]>[0]) {
    this.created.push({ content: input.content });
    return { id: this.created.length };
  }

  async deleteReaction(input: Parameters<GitHubReactionClient["deleteReaction"]>[0]) {
    this.deleted.push(input);
  }
}
