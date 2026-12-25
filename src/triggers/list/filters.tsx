import { useId, useState, type ChangeEvent, type ReactNode } from "react";
import { FormField } from "../../components/app/form-field.js";
import { ListFilters, ListFilterSelect } from "../../components/app/list-filters.js";
import { LIST_RESULT_ACTION } from "../../components/app/list-result-announcement.js";
import { Button } from "../../components/ui/button.js";
import { LIST_PROVIDERS, LIST_PROVIDER_LABELS } from "../list-providers.js";
import {
  TRIGGER_NAME_SEARCH_MAX,
  triggerSearchSchema,
  type TriggerSearch,
} from "../trigger-query.js";
import { LIST_FILTERS_ID, triggerListRoute } from "./table.js";

const PROVIDER_OPTIONS = LIST_PROVIDERS.map((value) => ({
  value,
  label: LIST_PROVIDER_LABELS[value],
}));

const STATE_OPTIONS = [
  { value: "enabled", label: "Enabled" },
  { value: "disabled", label: "Disabled" },
];

/** The name box follows the address bar, so a back step or a cleared filter changes what it shows. */
function useSearchNameField(query: string | undefined) {
  const [name, setName] = useState(query ?? "");
  const [appliedQuery, setAppliedQuery] = useState(query);
  if (query !== appliedQuery) {
    setAppliedQuery(query);
    setName(query ?? "");
  }
  return [name, setName] as const;
}

interface TriggerListFiltersProps {
  search: TriggerSearch;
  children: ReactNode;
}

export function TriggerListFilters({ search, children }: TriggerListFiltersProps) {
  const navigate = triggerListRoute.useNavigate();
  const [name, setName] = useSearchNameField(search.q);
  const nameId = useId();
  const setFilter = (filter: string, value: string) => {
    void navigate({
      state: LIST_RESULT_ACTION,
      search: (previous) =>
        triggerSearchSchema.parse({
          ...previous,
          [filter]: value || undefined,
          cursor: undefined,
        }),
    });
  };
  const change = ({ currentTarget }: ChangeEvent<HTMLSelectElement>) =>
    setFilter(currentTarget.name, currentTarget.value);
  const submit = (event: ChangeEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFilter("q", name);
  };
  return (
    <ListFilters id={LIST_FILTERS_ID}>
      <form className="flex min-w-0 items-end gap-2" onSubmit={submit}>
        <FormField
          id={nameId}
          name="q"
          kind="text"
          label="Search triggers"
          value={name}
          maxLength={TRIGGER_NAME_SEARCH_MAX}
          onChange={setName}
        />
        <Button type="submit" variant="outline">
          Search
        </Button>
      </form>
      <ListFilterSelect
        name="state"
        label="State"
        allLabel="All states"
        options={STATE_OPTIONS}
        value={search.state}
        onChange={change}
      />
      <ListFilterSelect
        name="provider"
        label="Provider"
        allLabel="All providers"
        options={PROVIDER_OPTIONS}
        value={search.provider}
        onChange={change}
      />
      {children}
    </ListFilters>
  );
}
