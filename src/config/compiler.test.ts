import {
  agentStep,
  compileHubConfig,
  compiledConfigurationHash,
  parseCompiledHubConfig,
  rawConfigurationHash,
  type CompiledHubConfig,
  type CompiledAgentStep,
  type CompiledStep,
  type CompiledTrigger,
} from "./compiler.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";

const environment = { name: "runner", kind: "daemon" as const, daemon: "runner", cwd: "/repo" };

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error("expected the list to have a first item");
  return item;
}

function configuration(overrides: Record<string, unknown> = {}) {
  return {
    environments: [environment],
    triggers: [
      {
        name: "run",
        on: "manual.run",
        max_runtime: "1h",
        steps: [
          {
            id: "work",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex", model: "small" },
            prompt: [{ text: "Do the work." }],
            allow_outputs: [{ type: "manual.reply", max: 2 }],
            auto_archive: true,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function legacyAllowOutputs(allowOutputs: CompiledAgentStep["allowOutputs"]) {
  return allowOutputs.map(({ type, max }) => ({ type, max }));
}

function legacyStep(step: CompiledStep) {
  return { ...step, allowOutputs: legacyAllowOutputs(agentStep(step).allowOutputs) };
}

function legacyTrigger(trigger: CompiledTrigger) {
  return { ...trigger, steps: trigger.steps.map(legacyStep) };
}

function legacyCompiledConfiguration(compiled: CompiledHubConfig): unknown {
  const cloned = structuredClone(compiled);
  return { ...cloned, triggers: cloned.triggers.map(legacyTrigger) };
}

describe("workflow compiler", () => {
  it("refuses a legacy workflow progress opt-in without a destination", () => {
    const authored = configuration();
    const trigger = first(authored.triggers);
    assert.throws(
      () => compileHubConfig({ ...authored, triggers: [{ ...trigger, progress_message: true }] }),
      {
        path: ["triggers", "run", "progress_message"],
        message: /^progress_message needs an event with a place to post:/u,
      },
    );
  });

  it("round-trips the ready-for-review event and its actor allowlist", () => {
    const authored = configuration();
    first(authored.triggers).on = "github.pull_request_ready_for_review";
    Reflect.set(first(authored.triggers), "filters", {
      repo: "owner/repo",
      from_users: ["maintainer"],
    });
    const compiled = compileHubConfig(authored);
    assert.equal(compiled.triggers[0]?.on, "github.pull_request_ready_for_review");
    assert.deepEqual(compiled.triggers[0]?.filters, {
      repo: "owner/repo",
      from_users: ["maintainer"],
    });
    assert.deepEqual(parseCompiledHubConfig(compiled), compiled);
  });

  it("preserves an authored startup timeout in stored compiled configurations", () => {
    const authored = configuration();
    Reflect.set(first(first(authored.triggers).steps), "startup_timeout", "3m");
    const compiled = compileHubConfig(authored);
    assert.equal(agentStep(compiled.triggers[0]?.steps[0]).startupTimeoutMs, 180_000);
    assert.deepEqual(parseCompiledHubConfig(compiled), compiled);
  });

  it.each([
    "paseo.event.github.delivery_id",
    "paseo.prompt",
    "paseo.context",
    "paseo.inputs.repo",
    "values.branch",
    "steps.prepare.outputs.branch",
  ])("rejects unsupported newBranch expression %s with field provenance", (expression) => {
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          environments: [
            {
              ...environment,
              worktree: {
                mode: "branch-off",
                newBranch: "trigger-${{ " + expression + " }}",
              },
            },
          ],
        }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.deepEqual(Reflect.get(error, "path"), [
          "environments",
          "runner",
          "worktree",
          "newBranch",
        ]);
        assert.match(
          error.message,
          /unsupported path|execution templates support only paseo\.execution\.id paths/iu,
        );
        return true;
      },
    );
  });

  it("accepts only the execution-scoped worktree merge value", () => {
    assert.doesNotThrow(() =>
      compileHubConfig({
        ...configuration(),
        environments: [
          {
            ...environment,
            worktree: {
              mode: "branch-off",
              newBranch: "trigger-${{ paseo.execution.id }}",
            },
          },
        ],
      }),
    );
  });

  it("accepts the execution id in a step title and stores the template", () => {
    const authored = configuration();
    Reflect.set(
      first(first(authored.triggers).steps),
      "title",
      "Intake · ${{ paseo.execution.id }}",
    );
    const compiled = compileHubConfig(authored);
    assert.equal(
      agentStep(compiled.triggers[0]?.steps[0]).title,
      "Intake · ${{ paseo.execution.id }}",
    );
    assert.deepEqual(parseCompiledHubConfig(compiled), compiled);
  });

  it.each(["paseo.prompt", "paseo.context", "paseo.inputs.repo", "values.branch"])(
    "rejects %s in a step title with field provenance",
    (expression) => {
      const authored = configuration();
      Reflect.set(
        first(first(authored.triggers).steps),
        "title",
        "Intake ${{ " + expression + " }}",
      );
      assert.throws(
        () => compileHubConfig(authored),
        (error) => {
          assert.ok(error instanceof Error);
          assert.deepEqual(Reflect.get(error, "path"), [
            "triggers",
            "run",
            "steps",
            "work",
            "title",
          ]);
          assert.match(error.message, /supports only paseo\.execution\.id/u);
          return true;
        },
      );
    },
  );

  it("preserves opaque provider options and leaves an omitted mode omitted", () => {
    const sourceOptions = {
      sandbox_workspace_write: {
        writable_roots: ["/var/cache/npm"],
        network_access: false,
      },
      native_null: null,
      native_template_string: "${{ provider.owns.this }}",
    };
    const raw = configuration();
    setAgent(raw, {
      provider: "codex",
      model: "gpt-5.5",
      options: sourceOptions,
    });

    const compiled = compileHubConfig(raw);
    const agent = agentStep(compiled.triggers[0]?.steps[0]).agent;
    assert.ok(agent !== undefined && !("selector" in agent));
    if (agent === undefined || "selector" in agent) return;
    const options = agent.options;

    assert.deepEqual(options, sourceOptions);
    assert.equal(agent.mode, undefined);
    assert.deepEqual(parseCompiledHubConfig(compiled), compiled);
    assert.notEqual(options, sourceOptions);
  });

  it.each([null, [], "native", true, 1])("rejects non-object provider options %#", (options) => {
    const raw = configuration();
    setAgent(raw, { provider: "codex", options });
    assert.throws(() => compileHubConfig(raw), /options/iu);
  });

  it("rejects non-JSON provider option values and authored tool policy", () => {
    const raw = configuration();
    setAgent(raw, {
      provider: "codex",
      options: { native: undefined },
    });
    assert.throws(() => compileHubConfig(raw), /options/iu);

    setAgent(raw, {
      provider: "codex",
      toolPolicy: {
        preapproved: [{ kind: "mcp", server: "hub", tool: "arbitrary" }],
      },
    });
    assert.throws(() => compileHubConfig(raw), /unrecognized key.*toolPolicy/iu);
  });

  it("compiles the complete multi-step contract and freezes it", () => {
    const compiled = compileHubConfig({
      ...configuration(),
      triggers: [
        {
          ...configuration().triggers[0],
          inputs: { repo: { type: "string", choices: ["paseo", "hub"] } },
          values: { selected: "${{ paseo.inputs.repo ?? steps.classify.outputs.repo }}" },
          steps: [
            {
              ...first(configuration().triggers).steps[0],
              id: "classify",
              if: "${{ paseo.inputs.repo == null }}",
              output: {
                schema: { type: "object", properties: { repo: { enum: ["paseo", "hub"] } } },
              },
            },
            {
              ...first(configuration().triggers).steps[0],
              id: "work",
              if: "${{ values.selected == 'hub' }}",
              prompt: [{ text: "${{ paseo.prompt }} / ${{ values.selected }}" }],
            },
          ],
        },
      ],
    });
    const trigger = first(compiled.triggers);
    assert.equal(trigger.steps.length, 2);
    assert.ok(trigger.values["selected"]);
    const firstStep = trigger.steps[0];
    assert.ok(firstStep?.output);
    const schema = firstStep.output.schema;
    assert.ok(typeof schema === "object" && schema !== null && !Array.isArray(schema));
    assert.equal(schema["type"], "object");
    assert.equal(Object.isFrozen(compiled), true);
    assert.equal(Object.isFrozen(trigger.steps[1]), true);
  });

  it("compiles required output declarations and rejects an unusable maximum", () => {
    const trigger = first(configuration().triggers);
    const step = first(trigger.steps);
    const compiled = compileHubConfig({
      ...configuration(),
      triggers: [
        {
          ...trigger,
          steps: [
            {
              ...step,
              allow_outputs: [{ type: "discord.reply", max: 1, required: true }],
            },
          ],
        },
      ],
    });
    assert.deepEqual(agentStep(compiled.triggers[0]?.steps[0]).allowOutputs, [
      { type: "discord.reply", max: 1, required: true },
    ]);

    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [
                { ...step, allow_outputs: [{ type: "discord.reply", max: 0, required: true }] },
              ],
            },
          ],
        }),
      /required outputs must have max at least 1/iu,
    );
  });

  it("keeps explicit step environment templates and applies safe GitHub authority defaults", () => {
    const raw = configuration();
    const step = first(first(raw.triggers).steps);
    Reflect.set(step, "env", {
      SOME_TOKEN: "prefix-${{ paseo.connections.some-connection.token }}",
    });
    Reflect.set(step, "github", {
      connection: "getpaseo-github",
      repositories: ["getpaseo/paseo"],
    });

    const compiled = compileHubConfig(raw);
    assert.deepEqual(agentStep(compiled.triggers[0]?.steps[0]).env, {
      SOME_TOKEN: "prefix-${{ paseo.connections.some-connection.token }}",
    });
    assert.deepEqual(agentStep(compiled.triggers[0]?.steps[0]).github, {
      connection: "getpaseo-github",
      repositories: ["getpaseo/paseo"],
      permissions: { contents: "read" },
      durationMs: 60 * 60 * 1000,
    });
    assert.deepEqual(parseCompiledHubConfig(compiled), compiled);
  });

  it("uses only the GitHub event repository when a GitHub step omits repositories", () => {
    const raw = configuration();
    const step = first(first(raw.triggers).steps);
    const compiled = compileHubConfig({
      ...raw,
      triggers: [
        {
          ...raw.triggers[0],
          on: "github.push",
          filters: { from_users: ["github-user"] },
          steps: [{ ...step, github: { connection: "getpaseo-github" } }],
        },
      ],
    });

    assert.deepEqual(agentStep(compiled.triggers[0]?.steps[0]).github, {
      connection: "getpaseo-github",
      permissions: { contents: "read" },
      durationMs: 60 * 60 * 1000,
    });
  });

  it("allows a project-scoped Linear scout but keeps reactive Linear triggers actor-allowlisted", () => {
    const raw = configuration();
    const trigger = first(raw.triggers);
    assert.doesNotThrow(() =>
      compileHubConfig({
        ...raw,
        triggers: [
          {
            ...trigger,
            on: "linear.issue_entered_scope",
            filters: { project: "linear-project-id", states: ["ready"] },
          },
        ],
      }),
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...raw,
          triggers: [{ ...trigger, on: "linear.issue_entered_scope", filters: {} }],
        }),
      /requires filters\.project/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...raw,
          triggers: [
            { ...trigger, on: "linear.comment_created", filters: { project: "linear-project-id" } },
          ],
        }),
      /filters\.from_users/iu,
    );
  });
  it("refuses a wildcard audience on Linear events instead of accepting a trigger that never fires", () => {
    const raw = configuration();
    const trigger = first(raw.triggers);
    const compile = (on: string, from_users: string[]) =>
      compileHubConfig({
        ...raw,
        triggers: [{ ...trigger, on, filters: { project: "linear-project-id", from_users } }],
      });

    for (const on of ["linear.comment_created", "linear.issue_assigned"]) {
      for (const users of [["*"], ["operator", " * "]]) {
        assert.throws(
          () => compile(on, users),
          /Linear events match named users.*cannot contain "\*"/iu,
        );
      }
      assert.doesNotThrow(() => compile(on, ["operator"]));
    }
    assert.throws(() => compile("linear.issue_entered_scope", ["*"]), /cannot contain "\*"/iu);
    assert.doesNotThrow(() => compile("linear.issue_entered_scope", ["operator"]));
  });

  it("keeps loading a stored revision whose Linear trigger holds a wildcard audience", () => {
    const raw = configuration();
    const trigger = first(raw.triggers);
    const stored = compileHubConfig(
      {
        ...raw,
        triggers: [
          trigger,
          {
            ...trigger,
            name: "everyone",
            on: "linear.comment_created",
            filters: { project: "linear-project-id", from_users: ["*"] },
          },
        ],
      },
      { allowStoredLinearWildcard: true },
    );

    const loaded = parseCompiledHubConfig(structuredClone(stored));

    assert.deepEqual(
      loaded.triggers.map(({ name }) => name),
      [trigger.name, "everyone"],
    );
  });

  it("requires explicit repositories for non-GitHub authority", () => {
    const raw = configuration();
    const step = first(first(raw.triggers).steps);
    assert.throws(
      () =>
        compileHubConfig({
          ...raw,
          triggers: [
            {
              ...raw.triggers[0],
              steps: [{ ...step, github: { connection: "getpaseo-github" } }],
            },
          ],
        }),
      /trigger run step work github\.repositories is required for non-GitHub triggers/iu,
    );
  });

  it("rejects GitHub authority values that could expand beyond authored scope", () => {
    const base = configuration();
    const step = first(first(base.triggers).steps);
    const cases = [
      {
        github: {
          connection: "getpaseo-github",
          repositories: ["getpaseo/paseo"],
          permissions: { contents: "admin" },
        },
        expected: /github\.permissions\.contents.*admin.*not supported/iu,
      },
      {
        github: {
          connection: "getpaseo-github",
          repositories: ["getpaseo/paseo"],
          permissions: { invented: "read" },
        },
        expected: /github\.permissions\.invented.*unknown GitHub permission/iu,
      },
      {
        github: {
          connection: "getpaseo-github",
          repositories: ["getpaseo/paseo"],
          duration: "2h",
        },
        expected: /github\.duration.*must not exceed 1h/iu,
      },
    ] as const;

    for (const candidate of cases) {
      assert.throws(
        () =>
          compileHubConfig({
            ...base,
            triggers: [{ ...base.triggers[0], steps: [{ ...step, github: candidate.github }] }],
          }),
        candidate.expected,
      );
    }
  });

  it.each([
    ["attestations", "write"],
    ["artifact_metadata", "read"],
    ["code_quality", "write"],
    ["merge_queues", "write"],
    ["organization_copilot_agent_settings", "read"],
    ["enterprise_custom_properties_for_organizations", "admin"],
  ] as const)("accepts the current GitHub App permission %s at level %s", (name, level) => {
    const raw = configuration();
    const step = first(first(raw.triggers).steps);
    Reflect.set(step, "github", {
      connection: "getpaseo-github",
      repositories: ["getpaseo/paseo"],
      permissions: { [name]: level },
    });

    const compiled = compileHubConfig(raw);
    assert.deepEqual(agentStep(compiled.triggers[0]?.steps[0]).github?.permissions, {
      [name]: level,
    });
  });

  it.each(["actions_variables", "repository_advisories"])(
    "rejects %s because it is not in the versioned installation-token request vocabulary",
    (name) => {
      const raw = configuration();
      const step = first(first(raw.triggers).steps);
      Reflect.set(step, "github", {
        connection: "getpaseo-github",
        repositories: ["getpaseo/paseo"],
        permissions: { [name]: "write" },
      });

      assert.throws(() => compileHubConfig(raw), /unknown GitHub permission/iu);
    },
  );

  it("rejects GitHub authority env collisions at the authored step boundary", () => {
    const raw = configuration();
    const step = first(first(raw.triggers).steps);
    Reflect.set(step, "env", {
      GH_TOKEN: "user-authored",
      GIT_CONFIG_COUNT: "1",
    });
    Reflect.set(step, "github", {
      connection: "getpaseo-github",
      repositories: ["getpaseo/paseo"],
    });

    assert.throws(
      () => compileHubConfig(raw),
      /trigger run step work env\.(GH_TOKEN|GIT_CONFIG_COUNT).*reserved/iu,
    );
  });

  it.each(["GITHUB_TOKEN", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_12", "GIT_TERMINAL_PROMPT"])(
    "rejects reserved GitHub environment key %s",
    (key) => {
      const raw = configuration();
      const step = first(first(raw.triggers).steps);
      Reflect.set(step, "env", { [key]: "user-authored" });
      Reflect.set(step, "github", {
        connection: "getpaseo-github",
        repositories: ["getpaseo/paseo"],
      });

      assert.throws(() => compileHubConfig(raw), /reserved by the step-level github authority/iu);
    },
  );

  it("rejects duplicate IDs, unknown references, forward references, and value cycles", () => {
    const trigger = first(configuration().triggers);
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [{ ...trigger, steps: [first(trigger.steps), first(trigger.steps)] }],
        }),
      /duplicate step id/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [{ ...trigger, values: { selected: "${{ steps.missing.outputs.repo }}" } }],
        }),
      /unknown step/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [
                { ...first(trigger.steps), if: "${{ steps.later.outputs.repo == 'hub' }}" },
                { ...first(trigger.steps), id: "later", output: { schema: { type: "object" } } },
              ],
            },
          ],
        }),
      /forward step/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              values: { first: "${{ values.second }}", second: "${{ values.first }}" },
            },
          ],
        }),
      /cycle/iu,
    );
  });

  it("requires declared output schemas for output paths and validates JSON Schema", () => {
    const trigger = first(configuration().triggers);
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [
                { ...first(trigger.steps), id: "first" },
                {
                  ...first(trigger.steps),
                  id: "second",
                  if: "${{ steps.first.outputs.repo == 'hub' }}",
                },
              ],
            },
          ],
        }),
      /without an output schema/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [{ ...first(trigger.steps), output: { schema: { type: "not-a-schema" } } }],
            },
          ],
        }),
      /invalid JSON Schema/iu,
    );
  });

  it("rejects every dynamic inline agent configuration", () => {
    const trigger = first(configuration().triggers);
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [{ ...first(trigger.steps), agent: { provider: "${{ paseo.prompt }}" } }],
            },
          ],
        }),
      /dynamic inline agent configurations are not allowed/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              inputs: { provider: { type: "string" } },
              steps: [
                { ...first(trigger.steps), agent: { provider: "${{ paseo.inputs.provider }}" } },
              ],
            },
          ],
        }),
      /dynamic inline agent configurations are not allowed/iu,
    );
  });

  it("allows ambient context only in authored step prompts", () => {
    const trigger = first(configuration().triggers);
    assert.doesNotThrow(() =>
      compileHubConfig({
        ...configuration(),
        triggers: [
          {
            ...trigger,
            steps: [{ ...first(trigger.steps), prompt: [{ text: "${{ paseo.context }}" }] }],
          },
        ],
      }),
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [{ ...first(trigger.steps), if: "${{ paseo.context }}" }],
            },
          ],
        }),
      /paseo\.context outside a step prompt/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [
                {
                  ...first(trigger.steps),
                  agent: { provider: "${{ paseo.context }}" },
                },
              ],
            },
          ],
        }),
      /dynamic inline agent configurations are not allowed/iu,
    );
  });

  it("rejects the removed prompt inventory compatibility key", () => {
    const trigger = first(configuration().triggers);
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [{ ...first(trigger.steps), inject_tool_inventory: false }],
            },
          ],
        }),
      /inject_tool_inventory|unrecognized key/iu,
    );
  });

  it("resolves finite referenced output authority and rejects unprovable composition authority", () => {
    const trigger = first(configuration().triggers);
    const outputSchema = {
      type: "object",
      properties: {
        provider: { $ref: "#/$defs/provider" },
      },
      $defs: { provider: { enum: ["codex"] } },
    };
    assert.doesNotThrow(() =>
      compileHubConfig(
        {
          ...configuration(),
          triggers: [
            {
              ...trigger,
              steps: [
                { ...first(trigger.steps), id: "classify", output: { schema: outputSchema } },
                {
                  ...first(trigger.steps),
                  id: "work",
                  agent: "${{ steps.classify.outputs.provider }}",
                },
              ],
            },
          ],
        },
        { namedAgents: { codex: { provider: "codex" } } },
      ),
    );
    assert.throws(
      () =>
        compileHubConfig(
          {
            ...configuration(),
            triggers: [
              {
                ...trigger,
                steps: [
                  {
                    ...first(trigger.steps),
                    id: "classify",
                    output: {
                      schema: {
                        type: "object",
                        properties: {
                          provider: { oneOf: [{ enum: ["codex"] }, { const: "opus" }] },
                        },
                      },
                    },
                  },
                  {
                    ...first(trigger.steps),
                    id: "work",
                    agent: "${{ steps.classify.outputs.provider }}",
                  },
                ],
              },
            ],
          },
          { namedAgents: { codex: { provider: "codex" }, opus: { provider: "claude" } } },
        ),
      /provable finite choices/iu,
    );
  });

  it("re-establishes the multi-step contract for stored JSON and hashes all compiled fields", () => {
    const compiled = compileHubConfig(configuration());
    assert.deepEqual(parseCompiledHubConfig(compiled), compiled);
    const legacyConfiguration = legacyCompiledConfiguration(compiled);
    assert.deepEqual(parseCompiledHubConfig(legacyConfiguration), compiled);
    assert.throws(
      () =>
        parseCompiledHubConfig({
          ...compiled,
          triggers: [{ ...first(compiled.triggers), steps: [] }],
        }),
      /invalid compiled workflow contract/iu,
    );
    assert.notEqual(rawConfigurationHash(configuration()), compiledConfigurationHash(compiled));
    assert.notEqual(
      compiledConfigurationHash(compiled),
      compiledConfigurationHash(
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...configuration().triggers[0],
              steps: [
                {
                  ...first(configuration().triggers).steps[0],
                  output: { schema: { type: "object" } },
                },
              ],
            },
          ],
        }),
      ),
    );
  });

  it("rejects removed trigger syntax and keeps manual partial behavior explicit", () => {
    assert.throws(
      () => compileHubConfig({ ...configuration(), timeout: "1m" }),
      /timeout.*max_runtime/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [{ ...configuration().triggers[0], environment: "runner" }],
        }),
      /trigger-level environment/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          triggers: [
            {
              ...configuration().triggers[0],
              steps: [
                {
                  ...first(configuration().triggers).steps[0],
                  prompt: [{ include: "partials/developer.md" }],
                },
              ],
            },
          ],
        }),
      /compiled without a prompt partial bundle/iu,
    );
  });

  it("rejects workflow steps that resolve to non-daemon environments", () => {
    const trigger = first(configuration().triggers);
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          environments: [{ name: "docker", kind: "docker", image: "paseo/test" }],
          triggers: [
            {
              ...trigger,
              steps: [{ ...first(trigger.steps), environment: "docker" }],
            },
          ],
        }),
      /daemon environment/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          environments: [{ name: "fly", kind: "fly", image: "paseo/test" }],
          triggers: [
            {
              ...trigger,
              steps: [{ ...first(trigger.steps), environment: "fly" }],
            },
          ],
        }),
      /daemon environment/iu,
    );
    assert.throws(
      () =>
        compileHubConfig({
          ...configuration(),
          environments: [environment, { name: "docker", kind: "docker", image: "paseo/test" }],
          triggers: [
            {
              ...trigger,
              inputs: { runner: { type: "string", choices: ["runner", "docker"] } },
              steps: [
                {
                  ...first(trigger.steps),
                  environment: "${{ paseo.inputs.runner }}",
                },
              ],
            },
          ],
        }),
      /environment choice docker must be a daemon environment/iu,
    );
  });
});

function setAgent(raw: ReturnType<typeof configuration>, agent: unknown): void {
  Reflect.set(first(first(raw.triggers).steps), "agent", agent);
}

describe("complete_on_turn_end compilation", () => {
  const authoredStep = (extra: Record<string, unknown>) => ({
    ...first(first(configuration().triggers).steps),
    complete_on_turn_end: true,
    ...extra,
  });
  const withStep = (step: Record<string, unknown>) => ({
    ...configuration(),
    triggers: [{ ...first(configuration().triggers), steps: [step] }],
  });

  it("compiles only when on, and leaves the compiled step unchanged when off", () => {
    const on = agentStep(compileHubConfig(withStep(authoredStep({}))).triggers[0]?.steps[0]);
    assert.equal(on.completeOnTurnEnd, true);
    const off = agentStep(
      compileHubConfig(withStep(authoredStep({ complete_on_turn_end: false }))).triggers[0]
        ?.steps[0],
    );
    assert.equal("completeOnTurnEnd" in off, false);
  });

  it("refuses an authored structured output", () => {
    assert.throws(
      () => compileHubConfig(withStep(authoredStep({ output: { schema: { type: "object" } } }))),
      /complete_on_turn_end cannot be combined with output\.schema/u,
    );
  });

  it("refuses an authored required output but allows an optional one", () => {
    assert.throws(
      () =>
        compileHubConfig(
          withStep(
            authoredStep({ allow_outputs: [{ type: "manual.reply", max: 1, required: true }] }),
          ),
        ),
      /complete_on_turn_end cannot be combined with a required output/u,
    );
    compileHubConfig(
      withStep(
        authoredStep({ allow_outputs: [{ type: "manual.reply", max: 1, required: false }] }),
      ),
    );
  });

  it("refuses the option on a script step", () => {
    assert.throws(
      () =>
        compileHubConfig(
          withStep({
            id: "work",
            environment: "runner",
            max_runtime: "10m",
            script: "true",
            complete_on_turn_end: true,
          }),
        ),
      /complete_on_turn_end/u,
    );
  });

  it("re-checks the contract for stored compiled JSON", () => {
    const compiled = compileHubConfig(withStep(authoredStep({})));
    assert.equal(
      agentStep(parseCompiledHubConfig(compiled).triggers[0]?.steps[0]).completeOnTurnEnd,
      true,
    );
    const stored = (step: Record<string, unknown>) => ({
      ...compiled,
      triggers: [
        {
          ...first(compiled.triggers),
          steps: [{ ...first(first(compiled.triggers).steps), ...step }],
        },
      ],
    });
    assert.throws(
      () => parseCompiledHubConfig(stored({ output: { schema: { type: "object" } } })),
      /invalid compiled workflow contract/iu,
    );
    assert.throws(
      () =>
        parseCompiledHubConfig(
          stored({ allowOutputs: [{ type: "manual.reply", max: 1, required: true }] }),
        ),
      /invalid compiled workflow contract/iu,
    );
  });
});
