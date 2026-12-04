/**
 * Runs a function component or hook through repeated renders with working state and effects, for
 * tests that need an effect to run without a browser. A test mocks `react` with `hookRuntime`,
 * so only the hooks below are supported and a child element is never rendered. It does not model
 * unmount, update batching or the double effects of StrictMode.
 */
class Cell<T> {
  constructor(public value: T) {}
}

const isCell = <T>(value: unknown): value is Cell<T> => value instanceof Cell;

interface Effect {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | undefined;
}

interface Instance {
  slots: unknown[];
  cursor: number;
  effects: (() => void)[];
  busy: boolean;
  dirty: boolean;
  update: () => void;
}

let active: Instance | undefined;

function cellAt<T>(make: () => T): { instance: Instance; cell: Cell<T> } {
  if (active === undefined) throw new Error("hook called outside renderWithEffects");
  const instance = active;
  const index = instance.cursor++;
  const existing: unknown = instance.slots[index];
  if (isCell<T>(existing)) return { instance, cell: existing };
  const cell = new Cell(make());
  instance.slots[index] = cell;
  return { instance, cell };
}

const changed = (before: readonly unknown[] | undefined, after: readonly unknown[] | undefined) =>
  before === undefined ||
  after === undefined ||
  before.length !== after.length ||
  before.some((value, index) => !Object.is(value, after[index]));

function useState<T>(initial: T) {
  const { instance, cell } = cellAt(() => initial);
  const set = (value: T) => {
    if (Object.is(cell.value, value)) return;
    cell.value = value;
    instance.update();
  };
  return [cell.value, set] as const;
}

function remember<T>(make: () => T, deps: readonly unknown[] | undefined): T {
  const { cell } = cellAt(() => ({ deps, value: make() }));
  if (changed(cell.value.deps, deps)) cell.value = { deps, value: make() };
  return cell.value.value;
}

function useCallback<T>(callback: T, deps?: readonly unknown[]): T {
  return remember(() => callback, deps);
}

function useMemo<T>(make: () => T, deps?: readonly unknown[]): T {
  return remember(make, deps);
}

function useRef<T>(initial: T) {
  const { cell } = cellAt(() => ({ current: initial }));
  return cell.value;
}

function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
  const { instance, cell } = cellAt<Effect | undefined>(() => undefined);
  const previous = cell.value;
  if (previous !== undefined && !changed(previous.deps, deps)) return;
  const next: Effect = { deps, cleanup: undefined };
  cell.value = next;
  instance.effects.push(() => {
    previous?.cleanup?.();
    const cleanup = effect();
    if (typeof cleanup === "function") next.cleanup = cleanup;
  });
}

export const hookRuntime = { useState, useMemo, useCallback, useRef, useEffect };

export interface Rendered<R> {
  readonly current: R;
  rerender: () => void;
}

export function renderWithEffects<P, R>(component: (props: P) => R, props: P): Rendered<R> {
  let result: R;
  const instance: Instance = {
    slots: [],
    cursor: 0,
    effects: [],
    busy: false,
    dirty: false,
    update() {
      if (instance.busy) {
        instance.dirty = true;
        return;
      }
      instance.busy = true;
      try {
        do {
          instance.dirty = false;
          instance.cursor = 0;
          active = instance;
          try {
            result = component(props);
          } finally {
            active = undefined;
          }
          for (const run of instance.effects.splice(0)) run();
        } while (instance.dirty);
      } finally {
        instance.busy = false;
      }
    },
  };
  instance.update();
  return {
    get current() {
      return result;
    },
    rerender: () => instance.update(),
  };
}
