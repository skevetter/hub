import type { WebhookSigningSettings } from "./webhook-signatures.js";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { z } from "zod";
import * as schema from "../db/schema.js";
import type { DatabaseRuntime } from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { createKeyCipher } from "../stored-keys/cipher.js";
import { revokeKeysOfDeletedTriggers } from "./deleted-trigger-keys.js";
import { OrganizationApiKeys } from "./api-keys.js";
import { OrganizationCliCredentials } from "./cli-credentials.js";
import { PublicCredentialAuthenticator } from "./public-credentials.js";
import {
  InstanceSetup,
  type InitialOperator,
  type InstanceClaim,
} from "../instance-setup/index.js";
import {
  defaultInstanceAuthPolicy,
  PASSWORD_MIN_LENGTH,
  type InstanceAuthPolicy,
} from "./instance-policy.js";
import { RegistrationAdmission, RegistrationAdmissionError } from "./registration-admission.js";
import type {
  OrganizationResourceReader,
  OrganizationResources,
} from "../organizations/resources.js";
import {
  OrganizationAccess,
  type AccountAccessValue,
  type AccountSession,
  type OrganizationAccessValue,
} from "./organization-access.js";
import { paseoOrganizationPlugin } from "./organization-policy.js";
import type { EntitlementsService } from "../entitlements/service.js";
import {
  UNLIMITED_PROVISIONING,
  type ProvisioningEntitlementResolver,
} from "../organizations/provisioning.js";
import { InstanceAppOnboarding } from "../instance-setup/app-onboarding.js";
import { TRUSTED_REQUEST_ORIGIN_HEADER } from "../http/request-origin.js";
import type { InvitationMailer } from "../invitations/index.js";
import { removeRevokedProvidedSecrets } from "../webhooks/store.js";
import type { AccountMailer } from "./account-emails.js";

interface CookieMutationOptions {
  requireOrigin?: boolean;
}

export interface AuthServer {
  handle(request: Request): Promise<Response>;
  browserAccount?(request: Request): Promise<Response>;
  signInEmail?(
    data: { email: string; password: string; invitation?: string | undefined },
    headers: Headers,
  ): Promise<"complete">;
  signUpEmail?(
    data: { name: string; email: string; password: string },
    headers: Headers,
    invitationId?: string,
  ): Promise<"complete" | "verificationRequired">;
  sendVerificationEmail?(email: string, headers: Headers, invitationId?: string): Promise<void>;
  requestPasswordReset?(email: string, headers: Headers): Promise<void>;
  resetPassword?(data: { token: string; newPassword: string }, headers: Headers): Promise<void>;
  signOut?(headers: Headers): Promise<void>;
  changePassword?(
    data: { currentPassword: string; newPassword: string },
    headers: Headers,
  ): Promise<void>;
  /** Renames the signed-in account only; the target row always comes from the session. */
  updateProfileName?(name: string, headers: Headers): Promise<void>;
  /** Creates the first operator on a pristine instance and signs the browser in. */
  claimInstance?(operator: InitialOperator, headers: Headers): Promise<InstanceClaim>;
  completeAppOnboarding?(request: Request): Promise<void>;
  resources(
    request: Request,
    organizations: OrganizationResources,
  ): Promise<OrganizationResourceReader>;
  resolveOrganizationAccess(request: Request): Promise<OrganizationAccessValue>;
  resolveAccount(request: Request): Promise<AccountAccessValue>;
  rejectCookieMutation(request: Request, options?: CookieMutationOptions): Response | undefined;
  initialize?(): Promise<void>;
  apiKeys?: OrganizationApiKeys;
  cliCredentials?: OrganizationCliCredentials;
  publicCredentials?: PublicCredentialAuthenticator;
  close(): Promise<void>;
}

export interface AuthServerOptions {
  webhookSigning?: WebhookSigningSettings;
  /** `PASEO_HUB_SECRETS_KEY`, which encrypts the signing secrets senders provide. */
  secretsKey?: string;
  database: DatabaseRuntime;
  locks: Locks;
  /** Owned by the composition root, injected here — auth consumes entitlements, never owns them. */
  entitlements: EntitlementsService;
  secret: string;
  baseURL: string;
  policy?: InstanceAuthPolicy;
  trustedClientIpHeader?: string;
  /** How a new organization is provisioned. Defaults to unlimited (self-hosted); the composition
   * root passes a billing-backed resolver when Stripe is configured. */
  provisioningEntitlements?: ProvisioningEntitlementResolver;
  /** Post-commit hook awaited after organization creation. Integration failures must never fail
   * or roll back the successfully created organization. Undefined self-hosted. */
  /** Post-commit hook fired when a membership change alters an organization's seat count. The
   * composition root wires billing's seat-quantity reporter here; undefined self-hosted. */
  onMembershipChanged?: (organizationId: string) => Promise<void>;
  /** Optional post-commit delivery for organization invitations. */
  invitationMailer?: InvitationMailer;
  /** Optional account email delivery. Configured public instances require verification. */
  accountMailer?: AccountMailer;
}

const sessionSchema = z.object({
  session: z
    .object({
      id: z.string(),
      userId: z.string(),
      activeOrganizationId: z.string().nullable().optional(),
    })
    .loose(),
  user: z
    .object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      mustChangePassword: z.boolean().optional(),
      isInstanceOperator: z.boolean().optional(),
    })
    .loose(),
});

const RAW_PRODUCT_PATHS = new Set([
  "/api/auth/get-session",
  "/api/auth/sign-up/email",
  "/api/auth/sign-in/email",
  "/api/auth/sign-out",
  "/api/auth/change-password",
  "/api/auth/verify-email",
]);

async function initializeAuth(
  database: DatabaseRuntime,
  locks: Locks,
  apiKeys: OrganizationApiKeys,
  instanceSetup: InstanceSetup,
): Promise<void> {
  await apiKeys.signing.checkReadiness();
  // Triggers deleted by an older build, or before deleting revoked keys, left theirs behind.
  await database.transaction((client) => revokeKeysOfDeletedTriggers(locks, client));
  await removeRevokedProvidedSecrets(database);
  await instanceSetup.initializeFromPolicy();
}

export function createAuthServer(options: AuthServerOptions): AuthServer {
  const database = options.database.drizzle();
  const policy = options.policy ?? defaultInstanceAuthPolicy();
  const provisioningEntitlements =
    options.provisioningEntitlements ?? (() => Promise.resolve(UNLIMITED_PROVISIONING));
  const apiKeys = new OrganizationApiKeys(
    options.database,
    options.locks,
    options.webhookSigning,
    options.secretsKey === undefined ? undefined : createKeyCipher(options.secretsKey),
  );
  const cliCredentials = new OrganizationCliCredentials(options.database);
  const publicCredentials = new PublicCredentialAuthenticator(apiKeys, cliCredentials);
  const registration = new RegistrationAdmission(options.database, options.locks, policy);
  const instanceSetup = new InstanceSetup({
    database: options.database,
    policy,
    provisioningEntitlements,
  });
  const appOnboarding = new InstanceAppOnboarding(options.database);
  const accountMailer = options.accountMailer;
  const auth = createAuthApi(options, database, accountMailer);
  const sessions = createSessionReader(auth);
  const access = new OrganizationAccess({
    pool: options.database,
    locks: options.locks,
    sessions,
    baseURL: options.baseURL,
    policy,
    apiKeys,
    cliCredentials,
    entitlements: options.entitlements,
    instanceSetup,
    appOnboarding,
    provisioningEntitlements,
    ...(options.onMembershipChanged === undefined
      ? {}
      : { onMembershipChanged: options.onMembershipChanged }),
    ...(options.invitationMailer === undefined
      ? {}
      : { invitationMailer: options.invitationMailer }),
  });
  const browserOrigin = new URL(options.baseURL).origin;
  const requestContext = { options, auth, access, registration, browserOrigin, sessions };

  return {
    ...createAuthRequestHandlers(requestContext),
    ...createAuthEmailActions({ ...requestContext, accountMailer }),
    ...createAuthLifecycleActions({ ...requestContext, instanceSetup, appOnboarding }),
    ...createProfileActions(requestContext),
    ...createAuthAccessActions(access, browserOrigin),
    initialize: () => initializeAuth(options.database, options.locks, apiKeys, instanceSetup),
    apiKeys,
    cliCredentials,
    publicCredentials,
    close: () => Promise.resolve(),
  };
}

function createAuthApi(
  options: AuthServerOptions,
  database: ReturnType<DatabaseRuntime["drizzle"]>,
  accountMailer: AccountMailer | undefined,
) {
  const authSchema = {
    user: schema.users,
    session: schema.sessions,
    account: schema.accounts,
    verification: schema.verifications,
    organization: schema.organizations,
    member: schema.members,
    invitation: schema.invitations,
  };
  return betterAuth({
    baseURL: options.baseURL,
    secret: options.secret,
    ...(options.trustedClientIpHeader === undefined
      ? {}
      : {
          advanced: {
            ipAddress: {
              ipAddressHeaders: [options.trustedClientIpHeader],
            },
          },
        }),
    database: drizzleAdapter(database, { provider: "pg", schema: authSchema }),
    ...authEmailOptions(accountMailer),
    user: {
      additionalFields: {
        mustChangePassword: {
          type: "boolean",
          defaultValue: false,
          input: false,
          returned: true,
        },
        // The instance operator flag: read into the session so cross-org operator authorization
        // resolves from it. Granted only by instance setup or SQL — never client input — so
        // `input: false` keeps it off every sign-up/update body. Threaded like mustChangePassword.
        isInstanceOperator: {
          type: "boolean",
          defaultValue: false,
          input: false,
          returned: true,
        },
      },
    },
    plugins: [paseoOrganizationPlugin(), tanstackStartCookies()],
  });
}

function authEmailOptions(accountMailer: AccountMailer | undefined) {
  return {
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      requireEmailVerification: accountMailer !== undefined,
      revokeSessionsOnPasswordReset: true,
      ...(accountMailer === undefined
        ? {}
        : { sendResetPassword: (email) => accountMailer.sendPasswordReset(email) }),
    },
    ...(accountMailer === undefined
      ? {}
      : {
          emailVerification: {
            autoSignInAfterVerification: true,
            sendOnSignIn: true,
            sendVerificationEmail: (email: Parameters<AccountMailer["sendVerificationEmail"]>[0]) =>
              accountMailer.sendVerificationEmail(email),
          },
        }),
  } satisfies Pick<BetterAuthOptions, "emailAndPassword" | "emailVerification">;
}

type AuthApi = ReturnType<typeof createAuthApi>;

function createSessionReader(auth: AuthApi) {
  return {
    async read(headers: Headers): Promise<AccountSession | undefined> {
      const value = await auth.api.getSession({ headers });
      const parsed = sessionSchema.safeParse(value);
      if (!parsed.success) return undefined;
      return {
        sessionId: parsed.data.session.id,
        userId: parsed.data.user.id,
        name: parsed.data.user.name,
        email: parsed.data.user.email,
        activeOrganizationId: parsed.data.session.activeOrganizationId ?? null,
        mustChangePassword: parsed.data.user.mustChangePassword ?? false,
        isInstanceOperator: parsed.data.user.isInstanceOperator ?? false,
      };
    },
  };
}

interface AuthRequestContext {
  options: AuthServerOptions;
  auth: AuthApi;
  access: OrganizationAccess;
  registration: RegistrationAdmission;
  browserOrigin: string;
  sessions: ReturnType<typeof createSessionReader>;
}

function createAuthRequestHandlers(
  context: AuthRequestContext,
): Pick<AuthServer, "handle" | "browserAccount"> {
  const { auth, access, registration, browserOrigin } = context;
  return {
    handle(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/auth/paseo/")) {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        return rejected !== undefined ? Promise.resolve(rejected) : access.handle(request);
      }
      if (path === "/api/auth/sign-up/email") {
        return registration
          .handleSignUp(request, (admittedRequest) => auth.handler(admittedRequest))
          .catch((error: unknown) => {
            if (error instanceof RegistrationAdmissionError) {
              return Response.json({ error: "registration_closed" }, { status: 403 });
            }
            throw error;
          });
      }
      return handleRawAuthRequest(request, path, context);
    },
    browserAccount: (request) => {
      const path = new URL(request.url).pathname;
      if (
        path === "/api/auth/change-password" ||
        path === "/api/auth/paseo/api-keys" ||
        path === "/api/auth/paseo/rotate-api-key-signing-secret" ||
        path === "/api/auth/paseo/retire-api-key-signing-secret" ||
        path === "/api/auth/paseo/replace-api-key-provided-secret"
      ) {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        if (path === "/api/auth/change-password") return changeRawPassword(request, context);
      }
      return access.handle(request);
    },
  };
}

function handleRawAuthRequest(
  request: Request,
  path: string,
  context: AuthRequestContext,
): Promise<Response> {
  const { auth, browserOrigin } = context;
  if (path === "/api/auth/change-password") {
    const rejected = rejectCrossOriginCookieMutation(
      request,
      requestBrowserOrigin(request, browserOrigin),
    );
    return rejected !== undefined ? Promise.resolve(rejected) : changeRawPassword(request, context);
  }
  if (!RAW_PRODUCT_PATHS.has(path) && !path.startsWith("/api/auth/reset-password/")) {
    return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
  }
  return auth.handler(request);
}

async function changeRawPassword(
  request: Request,
  { auth, options, sessions }: AuthRequestContext,
): Promise<Response> {
  const session = await sessions.read(request.headers);
  const body = await request
    .clone()
    .json()
    .then((value: unknown) => value)
    .catch(() => undefined);
  const response =
    typeof body === "object" && body !== null
      ? await auth.handler(
          new Request(request.url, {
            method: "POST",
            headers: request.headers,
            body: JSON.stringify({ ...body, revokeOtherSessions: true }),
          }),
        )
      : await auth.handler(request);
  if (response.ok && session !== undefined) {
    await options.database.query(`update "user" set must_change_password = false where id = $1`, [
      session.userId,
    ]);
  }
  return response;
}

function createAuthEmailActions({
  options,
  auth,
  registration,
  browserOrigin,
  accountMailer,
}: Pick<AuthRequestContext, "options" | "auth" | "registration" | "browserOrigin"> & {
  accountMailer: AccountMailer | undefined;
}): Pick<
  AuthServer,
  "signInEmail" | "signUpEmail" | "sendVerificationEmail" | "requestPasswordReset" | "resetPassword"
> {
  return {
    async signInEmail(data, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.signInEmail({
        body: {
          email: data.email,
          password: data.password,
          callbackURL: accountCallback(options.baseURL, data.invitation),
        },
        headers,
      });
      return "complete";
    },
    async signUpEmail(data, headers, invitationId) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await registration.withAdmission(data.email, invitationId, async () => {
        await auth.api.signUpEmail({
          body: { ...data, callbackURL: accountCallback(options.baseURL, invitationId) },
          headers,
        });
      });
      return accountMailer === undefined ? "complete" : "verificationRequired";
    },
    async sendVerificationEmail(email, headers, invitationId) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.sendVerificationEmail({
        body: { email, callbackURL: accountCallback(options.baseURL, invitationId) },
        headers,
      });
    },
    async requestPasswordReset(email, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.requestPasswordReset({
        body: { email, redirectTo: passwordResetCallback(options.baseURL) },
        headers,
      });
    },
    async resetPassword(data, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.resetPassword({ body: data, headers });
    },
  };
}

function createAuthLifecycleActions({
  options,
  auth,
  access,
  browserOrigin,
  sessions,
  instanceSetup,
  appOnboarding,
}: Omit<AuthRequestContext, "registration"> & {
  instanceSetup: InstanceSetup;
  appOnboarding: InstanceAppOnboarding;
}): Pick<AuthServer, "claimInstance" | "completeAppOnboarding" | "signOut" | "changePassword"> {
  return {
    async claimInstance(operator, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const claim = await instanceSetup.claim(operator);
      if (claim.status !== "claimed") return claim;
      // The account exists and owns the instance the moment the claim commits; signing in here
      // is what turns that into the operator's browser session. A failure past this point costs
      // them a sign-in, never the claim.
      await auth.api.signInEmail({
        body: { email: operator.email, password: operator.password },
        headers,
      });
      return claim;
    },
    async completeAppOnboarding(request) {
      const rejected = rejectCrossOriginCookieMutation(
        request,
        requestBrowserOrigin(request, browserOrigin),
      );
      if (rejected !== undefined) throw new Error("invalid origin");
      const account = await access.account(request);
      if (!account.isInstanceOperator) throw new Error("forbidden");
      await appOnboarding.complete();
    },
    async signOut(headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.signOut({ headers });
    },
    async changePassword(data, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const session = await sessions.read(headers);
      if (session === undefined) throw new Error("unauthenticated");
      await auth.api.changePassword({
        body: { ...data, revokeOtherSessions: true },
        headers,
      });
      await options.database.query(
        `update "user" set must_change_password = false, updated_at = now() where id = $1`,
        [session.userId],
      );
    },
  };
}

function createProfileActions({
  options,
  browserOrigin,
  sessions,
}: Pick<AuthRequestContext, "options" | "browserOrigin" | "sessions">): Pick<
  AuthServer,
  "updateProfileName"
> {
  return {
    async updateProfileName(name, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const session = await sessions.read(headers);
      if (session === undefined) throw new Error("unauthenticated");
      if (session.mustChangePassword) throw new Error("password change required");
      await options.database.query(
        `update "user" set name = $1, updated_at = now() where id = $2`,
        [name, session.userId],
      );
    },
  };
}

function createAuthAccessActions(
  access: OrganizationAccess,
  browserOrigin: string,
): Pick<
  AuthServer,
  "resources" | "resolveOrganizationAccess" | "resolveAccount" | "rejectCookieMutation"
> {
  return {
    async resources(request, organizations) {
      return access.resources(request, organizations);
    },
    resolveOrganizationAccess: (request) => access.resolve(request),
    resolveAccount: (request) => access.account(request),
    rejectCookieMutation: (request, originPolicy) =>
      rejectCrossOriginCookieMutation(
        request,
        requestBrowserOrigin(request, browserOrigin),
        originPolicy,
      ),
  };
}

function requestBrowserOrigin(request: Request, fallback: string): string {
  return headersBrowserOrigin(request.headers, fallback);
}

function accountCallback(baseURL: string, invitationId?: string): string {
  const callback = new URL("/", baseURL);
  callback.searchParams.set("auth", "email-verification");
  if (invitationId !== undefined) callback.searchParams.set("invitation", invitationId);
  return callback.toString();
}

function passwordResetCallback(baseURL: string): string {
  const callback = new URL("/", baseURL);
  callback.searchParams.set("auth", "password-reset");
  return callback.toString();
}

function headersBrowserOrigin(headers: Headers, fallback: string): string {
  const trusted = headers.get(TRUSTED_REQUEST_ORIGIN_HEADER);
  if (trusted === null) return fallback;
  const url = new URL(trusted);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("invalid trusted request origin");
  }
  return url.origin;
}

function requireBrowserOrigin(headers: Headers, browserOrigin: string): void {
  const suppliedOrigin = headers.get("origin") ?? headers.get("referer");
  if (suppliedOrigin === null || suppliedOrigin === "null") throw new Error("invalid origin");
  try {
    if (new URL(suppliedOrigin).origin === browserOrigin) return;
  } catch {
    // Invalid browser origins are rejected below.
  }
  throw new Error("invalid origin");
}

function rejectCrossOriginCookieMutation(
  request: Request,
  browserOrigin: string,
  { requireOrigin = false }: CookieMutationOptions = {},
): Response | undefined {
  if (request.method !== "POST" || (!requireOrigin && !request.headers.has("cookie")))
    return undefined;
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return authBoundaryError(
      "Cross-site navigation login blocked. This request appears to be a CSRF attack.",
      "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
    );
  }
  return rejectInvalidCookieMutationOrigin(request, browserOrigin, requireOrigin);
}

function rejectInvalidCookieMutationOrigin(
  request: Request,
  browserOrigin: string,
  requireOrigin: boolean,
): Response | undefined {
  const origin = request.headers.get("origin");
  const suppliedOrigin = requireOrigin ? origin : (origin ?? request.headers.get("referer"));
  if (suppliedOrigin === null || suppliedOrigin === "null") {
    return authBoundaryError("Missing or null Origin", "MISSING_OR_NULL_ORIGIN");
  }
  try {
    if (
      requireOrigin
        ? suppliedOrigin === browserOrigin
        : new URL(suppliedOrigin).origin === browserOrigin
    )
      return undefined;
  } catch {
    // Invalid browser origins fail through the same public boundary as hostile origins.
  }
  return authBoundaryError("Invalid origin", "INVALID_ORIGIN");
}

function authBoundaryError(message: string, code: string): Response {
  return Response.json({ message, code }, { status: 403 });
}
