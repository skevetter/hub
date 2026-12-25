import { useCallback, useMemo, useState } from "react";
import { FailureAlert, WarningAlert, type Failure } from "../components/app/failure-alert.js";
import { FormField } from "../components/app/form-field.js";
import { SegmentedControl } from "../components/app/segmented-control.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import {
  profileSecretSources,
  profileUsesHeader,
  SIGNATURE_PROFILES,
  signatureProfileSchema,
  type SecretSource,
  type SignatureProfile,
} from "../auth/api-key-contract.js";
import {
  DEFAULT_SIGNER_PRESET,
  SIGNATURE_PROFILE_LABELS,
  SIGNER_PRESETS,
  type SignerPreset,
} from "./signer-presets.js";

export interface SignerTargets {
  status: "pending" | "error" | "success";
  error: Failure;
  targets: readonly { id: string; name: string }[];
  retry: () => void;
}

const SOURCE_LABELS: Record<SecretSource, string> = {
  generated: "Hub makes it",
  provided: "Sender made it",
};

interface Settings {
  preset: SignerPreset;
  profile: SignatureProfile;
  header: string;
  prefix: string;
  source: SecretSource;
}

function settingsFor(preset: SignerPreset): Settings {
  const { profile, header = "", prefix = "", secretSource } = preset;
  return { preset, profile, header, prefix, source: secretSource };
}

/** A source the profile cannot use falls back to the one it can. */
function sourceFor(profile: SignatureProfile, wanted: SecretSource): SecretSource {
  const sources = profileSecretSources(profile);
  return sources.includes(wanted) ? wanted : (sources[0] ?? "generated");
}

function useSignerSettings() {
  const [settings, setSettings] = useState(() => settingsFor(DEFAULT_SIGNER_PRESET));
  const choosePreset = useCallback((id: string) => {
    const preset = SIGNER_PRESETS.find((candidate) => candidate.id === id);
    if (preset !== undefined) setSettings(settingsFor(preset));
  }, []);
  const chooseProfile = useCallback((value: string) => {
    const profile = signatureProfileSchema.parse(value);
    setSettings((current) => ({ ...current, profile, source: sourceFor(profile, current.source) }));
  }, []);
  const setHeader = useCallback(
    (header: string) => setSettings((current) => ({ ...current, header })),
    [],
  );
  const setPrefix = useCallback(
    (prefix: string) => setSettings((current) => ({ ...current, prefix })),
    [],
  );
  const setSource = useCallback((value: string) => {
    const source = value === "provided" ? "provided" : "generated";
    setSettings((current) => ({ ...current, source }));
  }, []);
  return { settings, choosePreset, chooseProfile, setHeader, setPrefix, setSource };
}

/**
 * The fields of a signed webhook key. A preset only pre-fills them; what is submitted is what the
 * fields say, read from the form by name.
 */
export function SignerFields({
  targets,
  providedSecretsAvailable,
}: {
  targets: SignerTargets;
  providedSecretsAvailable: boolean;
}) {
  const { settings, choosePreset, chooseProfile, setHeader, setPrefix, setSource } =
    useSignerSettings();
  const { preset, profile, source, header, prefix } = settings;
  return (
    <>
      <TriggerChoice targets={targets} />
      <SchemeChoices
        preset={preset}
        profile={profile}
        onPreset={choosePreset}
        onProfile={chooseProfile}
      />
      <HeaderFields
        profile={profile}
        header={header}
        prefix={prefix}
        onHeader={setHeader}
        onPrefix={setPrefix}
      />
      <SecretFields
        profile={profile}
        source={source}
        available={providedSecretsAvailable}
        onSourceChange={setSource}
      />
      <DeliveryWarning profile={profile} />
    </>
  );
}

function SchemeChoices({
  preset,
  profile,
  onPreset,
  onProfile,
}: {
  preset: SignerPreset;
  profile: SignatureProfile;
  onPreset: (id: string) => void;
  onProfile: (profile: string) => void;
}) {
  return (
    <>
      <FormField id="signer-preset" label="Service" description={preset.hint}>
        {(control) => (
          <Select value={preset.id} onValueChange={onPreset}>
            <SelectTrigger {...control}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SIGNER_PRESETS.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormField>
      <FormField id="signer-profile" label="Signature type">
        {(control) => (
          <Select name="profile" value={profile} onValueChange={onProfile}>
            <SelectTrigger {...control}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SIGNATURE_PROFILES.map((option) => (
                <SelectItem key={option} value={option}>
                  {SIGNATURE_PROFILE_LABELS[option]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormField>
    </>
  );
}

function HeaderFields({
  profile,
  header,
  prefix,
  onHeader,
  onPrefix,
}: {
  profile: SignatureProfile;
  header: string;
  prefix: string;
  onHeader: (header: string) => void;
  onPrefix: (prefix: string) => void;
}) {
  return (
    <>
      {profileUsesHeader(profile) ? (
        <FormField
          kind="text"
          id="signer-header"
          name="header"
          label="Header name"
          required
          maxLength={64}
          pattern={"[A-Za-z0-9\\-]{1,64}"}
          value={header}
          onChange={onHeader}
        />
      ) : null}
      {profile === "hmac_sha256_hex" ? (
        <FormField
          kind="text"
          id="signer-prefix"
          name="prefix"
          label="Value prefix"
          description="Text before the signature in the header, such as sha256=. Leave empty if none."
          maxLength={32}
          value={prefix}
          onChange={onPrefix}
        />
      ) : null}
    </>
  );
}

function SecretFields({
  profile,
  source,
  available,
  onSourceChange,
}: {
  profile: SignatureProfile;
  source: SecretSource;
  available: boolean;
  onSourceChange: (source: string) => void;
}) {
  const options = useMemo(
    () => profileSecretSources(profile).map((value) => ({ value, label: SOURCE_LABELS[value] })),
    [profile],
  );
  return (
    <>
      <input type="hidden" name="secretSource" value={source} />
      {options.length > 1 ? (
        <SegmentedControl
          label="Secret"
          description="Who made the secret?"
          value={source}
          onChange={onSourceChange}
          options={options}
        />
      ) : null}
      {source === "provided" && !available ? (
        <WarningAlert title="Stored keys are off">
          Set PASEO_HUB_SECRETS_KEY and restart Hub to keep a secret the sender made.
        </WarningAlert>
      ) : null}
      {source === "provided" && available ? (
        <FormField
          kind="secret"
          id="signer-secret"
          name="secret"
          label="Signing secret from the sender"
          description="Hub encrypts it and never shows it again."
          required
          minLength={8}
          maxLength={512}
        />
      ) : null}
    </>
  );
}

function TriggerChoice({ targets: { status, error, targets, retry } }: { targets: SignerTargets }) {
  return (
    <>
      <FormField
        id="signer-target"
        label="Manual trigger"
        required
        description="This key can send events to this trigger only. Its scope is Send events."
      >
        {(control) => (
          <Select name="targetTriggerId" required disabled={targets.length === 0}>
            <SelectTrigger {...control}>
              <SelectValue placeholder="Select a trigger" />
            </SelectTrigger>
            <SelectContent>
              {targets.map((target) => (
                <SelectItem key={target.id} value={target.id}>
                  {target.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormField>
      {status === "error" && (
        <FailureAlert
          title="Triggers unavailable"
          error={error}
          fallback="Reload the trigger list before creating a signed webhook key."
          onRetry={retry}
        />
      )}
      {status === "pending" && <p>Loading triggers...</p>}
      {status === "success" && targets.length === 0 && (
        <p>Create or enable a manual trigger first.</p>
      )}
    </>
  );
}

function DeliveryWarning({ profile }: { profile: SignatureProfile }) {
  if (profile === "stripe" || profile === "standard_webhooks") return null;
  return (
    <WarningAlert title="Identical bodies are accepted once per key">
      {profile === "shared_token"
        ? "A shared token does not sign the body, so anyone who holds it can send anything."
        : "The signature has no timestamp. A captured body Hub never accepted can still arrive later."}
    </WarningAlert>
  );
}
