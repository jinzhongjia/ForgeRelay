import type { JSX, Ref } from "solid-js";
import { Show } from "solid-js";

/* Field wrapper: label + control + help/error, with htmlFor wiring. */

export interface FieldProps {
  label: string;
  id?: string;
  help?: string;
  error?: string;
  required?: boolean;
  children?: JSX.Element;
}

export function Field(props: FieldProps) {
  return (
    <div class="field">
      <label class="field-label" for={props.id}>
        {props.label}
        {props.required === true ? <span aria-hidden="true"> *</span> : null}
      </label>
      {props.children}
      <Show when={props.error !== undefined && props.error !== ""}>
        <p class="field-error" role="alert">
          {props.error}
        </p>
      </Show>
      <Show when={props.help !== undefined}>
        <p class="field-help">{props.help}</p>
      </Show>
    </div>
  );
}

export interface InputProps {
  id?: string;
  name?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  min?: string | number;
  max?: string | number;
  step?: string | number;
  maxLength?: number;
  pattern?: string;
  inputMode?: "none" | "text" | "tel" | "url" | "email" | "numeric" | "decimal" | "search";
  autocomplete?: string;
  ariaLabel?: string;
  class?: string;
  ref?: Ref<HTMLInputElement>;
  onInput?: (event: InputEvent & { currentTarget: HTMLInputElement }) => void;
  onChange?: (event: Event & { currentTarget: HTMLInputElement }) => void;
}

export function Input(props: InputProps) {
  return (
    <input
      ref={props.ref}
      id={props.id}
      name={props.name}
      type={props.type ?? "text"}
      class={`input ${props.class ?? ""}`}
      value={props.value ?? ""}
      placeholder={props.placeholder}
      disabled={props.disabled}
      required={props.required}
      min={props.min}
      max={props.max}
      step={props.step}
      maxlength={props.maxLength}
      pattern={props.pattern}
      inputmode={props.inputMode}
      autocomplete={props.autocomplete}
      aria-label={props.ariaLabel}
      onInput={(event) => props.onInput?.(event)}
      onChange={(event) => props.onChange?.(event)}
    />
  );
}

export interface SelectProps {
  id?: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  required?: boolean;
  ariaLabel?: string;
  class?: string;
  onChange?: (event: Event & { currentTarget: HTMLSelectElement }) => void;
  children?: JSX.Element;
}

export function Select(props: SelectProps) {
  return (
    <select
      id={props.id}
      name={props.name}
      class={`select ${props.class ?? ""}`}
      value={props.value}
      disabled={props.disabled}
      required={props.required}
      aria-label={props.ariaLabel}
      onChange={(event) => props.onChange?.(event)}
    >
      {props.children}
    </select>
  );
}

export interface TextareaProps {
  id?: string;
  name?: string;
  value?: string;
  rows?: number;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  spellcheck?: boolean;
  ariaLabel?: string;
  class?: string;
  onInput?: (event: InputEvent & { currentTarget: HTMLTextAreaElement }) => void;
}

export function Textarea(props: TextareaProps) {
  return (
    <textarea
      id={props.id}
      name={props.name}
      class={`textarea ${props.class ?? ""}`}
      value={props.value ?? ""}
      rows={props.rows}
      placeholder={props.placeholder}
      disabled={props.disabled}
      required={props.required}
      spellcheck={props.spellcheck ?? false}
      aria-label={props.ariaLabel}
      onInput={(event) => props.onInput?.(event)}
    />
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label?: string;
  id?: string;
  ariaLabel?: string;
}

/** Toggle switch (button with role=switch); keyboard operable natively. */
export function Switch(props: SwitchProps) {
  return (
    <span class="switch-wrap">
      <button
        id={props.id}
        type="button"
        role="switch"
        aria-checked={props.checked}
        aria-label={props.ariaLabel}
        class={`switch ${props.checked ? "is-on" : ""}`}
        disabled={props.disabled === true}
        onClick={() => {
          if (props.disabled !== true) props.onChange(!props.checked);
        }}
      >
        <span class="switch-knob" aria-hidden="true" />
      </button>
      <Show when={props.label !== undefined}>
        <span>{props.label}</span>
      </Show>
    </span>
  );
}

export interface CheckboxProps {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label?: string;
  id?: string;
}

export function Checkbox(props: CheckboxProps) {
  return (
    <label class="checkbox-row" for={props.id}>
      <input
        id={props.id}
        type="checkbox"
        class="checkbox-input"
        checked={props.checked}
        disabled={props.disabled === true}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
      <Show when={props.label !== undefined}>
        <span>{props.label}</span>
      </Show>
    </label>
  );
}
