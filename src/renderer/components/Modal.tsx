import { type ReactNode, useEffect, useId, useRef } from 'react'
import { X } from 'lucide-react'

interface ModalProps { title: string; children: ReactNode; onClose: () => void; labelledBy?: string }

export function Modal({ title, children, onClose, labelledBy }: ModalProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const dialog = dialogRef.current
    const focusable = () => Array.from(dialog?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])') ?? [])
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); return }
      if (event.key !== 'Tab') return
      const items = focusable()
      if (!items.length) return
      if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus() }
      if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0]?.focus() }
    }
    document.addEventListener('keydown', onKeyDown)
    const frame = requestAnimationFrame(() => (dialog?.querySelector<HTMLElement>('input[type="password"], [data-autofocus]') ?? focusable()[0])?.focus())
    return () => { cancelAnimationFrame(frame); document.removeEventListener('keydown', onKeyDown); returnFocus.current?.focus() }
  }, [])
  return <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby={labelledBy ?? titleId} ref={dialogRef}>
      <header className="modal-header"><h2 id={labelledBy ?? titleId}>{title}</h2><button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть окно" title="Закрыть"><X size={19} /></button></header>
      {children}
    </div>
  </div>
}
