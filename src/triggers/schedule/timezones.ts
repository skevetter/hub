/** The timezones a picker offers, as `Combobox` options. */
export const TIMEZONES = [...new Set(["UTC", ...Intl.supportedValuesOf("timeZone")])].map(
  (value) => ({
    value,
    label: value,
    keywords: [value.replaceAll("_", " ")],
  }),
);
