import { useEffect, useState } from 'react'
import { Sheet } from './Sheet'
import type { SchemaField } from '../renderer/json-schema-form'
import { coerceFieldValue } from '../renderer/json-schema-form'
import styles from './MissingInputsSheet.module.css'

export interface MissingInputsSheetProps {
  /** The pending tap, or `null` when nothing is missing. */
  fields: SchemaField[] | null
  /** Confirm — the coerced values for the fields the user filled. */
  onSubmit: (values: Record<string, unknown>) => void
  /** Hand the tap to the agent instead of filling the form. */
  onAskAgent: () => void
  /** Close without sending anything. */
  onDismiss: () => void
}

/**
 * The `missing_inputs` modal.
 *
 * The server answered a tap with the tool's own JSON Schema and the list of
 * parameters the tap did not carry; this renders one control per missing
 * parameter using the shared `.moumantai-*` form styles, so the modal looks
 * like the face it came from. Nothing ran server-side yet — submitting
 * re-sends the same action with the values merged in.
 */
export function MissingInputsSheet({
  fields,
  onSubmit,
  onAskAgent,
  onDismiss,
}: MissingInputsSheetProps) {
  const [values, setValues] = useState<Record<string, string | boolean>>({})

  // A new tap means a fresh form; keeping the old values would submit them.
  useEffect(() => {
    setValues({})
  }, [fields])

  if (fields === null) return null

  const set = (key: string, value: string | boolean) =>
    setValues((prev) => ({ ...prev, [key]: value }))

  const missingRequired = fields.some(
    (f) => f.required && f.kind !== 'boolean' && !String(values[f.key] ?? '').trim(),
  )

  const submit = () => {
    const out: Record<string, unknown> = {}
    for (const field of fields) {
      const raw = values[field.key]
      if (raw === undefined) continue
      const coerced = coerceFieldValue(field, raw)
      if (coerced !== undefined) out[field.key] = coerced
    }
    onSubmit(out)
  }

  return (
    <Sheet open onDismiss={onDismiss} title="A bit more detail">
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault()
          if (!missingRequired) submit()
        }}
      >
        <div className={styles.fields}>
          {fields.map((field) => (
            <div className={styles.field} key={field.key}>
              {field.kind === 'boolean' ? (
                <label className="moumantai-checkbox-label">
                  <input
                    className="moumantai-checkbox"
                    type="checkbox"
                    checked={values[field.key] === true}
                    onChange={(e) => set(field.key, e.target.checked)}
                  />
                  {field.label}
                </label>
              ) : field.kind === 'enum' ? (
                <label className={styles.selectLabel}>
                  <span>{field.label}</span>
                  <select
                    className="moumantai-select"
                    value={String(values[field.key] ?? '')}
                    onChange={(e) => set(field.key, e.target.value)}
                  >
                    <option value="">—</option>
                    {(field.enumValues ?? []).map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="moumantai-textfield">
                  <input
                    type={field.kind === 'string' ? 'text' : 'number'}
                    step={field.kind === 'number' ? '0.01' : undefined}
                    placeholder=" "
                    value={String(values[field.key] ?? '')}
                    onChange={(e) => set(field.key, e.target.value)}
                  />
                  <label>{field.label}</label>
                </div>
              )}
              {field.description && <span className={styles.hint}>{field.description}</span>}
            </div>
          ))}
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className="moumantai-button moumantai-button--text"
            onClick={onAskAgent}
          >
            Ask the agent
          </button>
          <button
            type="submit"
            className="moumantai-button moumantai-button--filled"
            disabled={missingRequired}
          >
            Done
          </button>
        </div>
      </form>
    </Sheet>
  )
}
