import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Drawer } from '../../components/ui/Drawer'
import { criarExtra, editarExtra, listarCoberturaExtra, type ExtraCoveragePerson, type ExtraInput, type ScheduledExtra } from '../../services/extras'
import type { Professional } from '../Professionals/types'
import { RpaFormModal } from './RpaFormModal'

export type ExtraOption = '12d' | '12n' | '24h'
export type ExtraSector = { id: string; name: string }
export type ExtraProfessional = Professional & { id: string }

const inputClass = 'mt-1.5 h-11 w-full rounded-xl border border-border bg-white px-3.5 text-sm text-text outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/15'
const compactClass = inputClass
const reasons = [
  ['ferias', 'Férias'], ['ausencia', 'Ausência'], ['atestado', 'Atestado médico'], ['reforco', 'Reforço'], ['outro', 'Outro'],
] as const

type FormProps = {
  sectors: ExtraSector[]
  professionals: ExtraProfessional[]
  year: number
  month: number
  publishedScaleAvailable: boolean
  extra?: ScheduledExtra | null
  onClose: () => void
  onSaved: (extra: ScheduledExtra) => Promise<void> | void
  onError: (message: string) => void
}

function initialForm(extra: ScheduledExtra | null | undefined, year: number, month: number): ExtraInput {
  return {
    data: extra?.data ?? `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`,
    opcao: extra?.opcao ?? '12d',
    setorId: typeof extra?.setorId === 'string' ? extra.setorId : extra?.setorId?._id ?? '',
    funcao: extra?.funcao ?? 'enfermeiro',
    substitutoId: typeof extra?.substitutoId === 'string' ? extra.substitutoId : extra?.substitutoId?.id ?? extra?.substitutoId?._id ?? '',
    motivo: extra?.motivo ?? 'reforco',
    cobertoId: typeof extra?.cobertoId === 'string' ? extra.cobertoId : extra?.cobertoId?.id ?? extra?.cobertoId?._id ?? '',
    observacao: extra?.observacao ?? '',
  }
}

function ProfessionalSelect({ label, value, onChange, professionals, required = false }: { label: string; value: string; onChange: (value: string) => void; professionals: ExtraProfessional[]; required?: boolean }) {
  return <label className="block text-[13px] font-semibold text-text">{label}{label === 'Quem será coberto' ? <span className="sr-only"> (profissional coberto)</span> : null}{required ? <span className="text-danger"> *</span> : null}
    <select aria-label={label === 'Quem será coberto' ? 'Profissional coberto' : undefined} required={required} value={value} onChange={(event) => onChange(event.target.value)} className={inputClass}>
      <option value="">Selecione</option>
      {professionals.map((person) => <option key={person.id} value={person.id}>{person.name} · {person.formation} · {person.bond}</option>)}
    </select>
  </label>
}

function FieldSelect({ label, value, onChange, children, required = false }: { label: string; value: string; onChange: (value: string) => void; children: ReactNode; required?: boolean }) {
  return <label className="block text-[13px] font-semibold text-text">{label}{required ? <span className="text-danger"> *</span> : null}<select required={required} value={value} onChange={(event) => onChange(event.target.value)} className={compactClass}>{children}</select></label>
}

export function ExtraFormDrawer({ sectors, professionals, year, month, publishedScaleAvailable, extra, onClose, onSaved, onError }: FormProps) {
  const [form, setForm] = useState<ExtraInput>(() => initialForm(extra, year, month))
  const [saving, setSaving] = useState(false)
  const [coverageProfessionals, setCoverageProfessionals] = useState<ExtraCoveragePerson[]>([])
  const [coverageLoading, setCoverageLoading] = useState(false)
  const [coverageError, setCoverageError] = useState('')
  const editing = Boolean(extra)
  const set = <K extends keyof ExtraInput>(key: K, value: ExtraInput[K]) => setForm((current) => ({ ...current, [key]: value }))

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const days = Array.from({ length: daysInMonth }, (_, index) => index + 1)

  useEffect(() => {
    if (form.motivo === 'reforco' || !form.data || !form.setorId || !form.funcao || (!publishedScaleAvailable && !editing)) {
      setCoverageProfessionals([])
      setCoverageError('')
      return
    }
    setCoverageLoading(true)
    setCoverageError('')
    let active = true
    listarCoberturaExtra({ data: form.data, setorId: form.setorId, funcao: form.funcao, opcao: form.opcao })
      .then((response) => {
        if (active) setCoverageProfessionals(response.itens)
      })
      .catch((cause: unknown) => {
        if (!active) return
        setCoverageProfessionals([])
        setCoverageError(cause instanceof Error ? cause.message : 'Não foi possível carregar os profissionais escalados nesse dia.')
      })
      .finally(() => {
        if (active) setCoverageLoading(false)
      })
    return () => { active = false }
  }, [form.data, form.funcao, form.motivo, form.opcao, form.setorId, publishedScaleAvailable, editing])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (form.motivo !== 'reforco' && !form.cobertoId) { onError('Informe o profissional coberto para este motivo.'); return }
    setSaving(true)
    try {
      const result = editing
        ? await editarExtra(extra!.id, { ...form, revisaoEsperada: extra!.revisao })
        : await criarExtra({ ...form, cobertoId: form.cobertoId || undefined })
      await onSaved(result)
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : 'Não foi possível salvar o extra.')
      setSaving(false)
    }
  }

  const eligibleProfessionals = professionals.filter((person) => person.status && (person.formation === 'Enfemeiro' ? form.funcao === 'enfermeiro' : form.funcao === 'tecnico'))
  return <Drawer id="extra-form" title={editing ? `Editar extra de ${typeof extra?.substitutoId === 'object' ? extra.substitutoId.nome ?? 'profissional' : 'profissional'}` : 'Registrar extra'} description="Informe os dados da cobertura" onClose={onClose} closeDisabled={saving}
    footer={<div className="flex items-center justify-end gap-2"><button type="button" onClick={onClose} disabled={saving} className="rounded-xl border border-border px-4 py-2.5 text-xs font-bold">Cancelar</button><button form="extra-form-submit" type="submit" disabled={saving} className="rounded-xl bg-primary px-4 py-2.5 text-xs font-bold text-white">{saving ? 'Salvando…' : editing ? 'Salvar' : 'Salvar extra'}</button></div>}>
    <form id="extra-form-submit" onSubmit={submit} className="space-y-5">
      {!editing ? <div className="flex gap-3 rounded-xl bg-[#eef8e9] p-4 text-sm text-primary"><span className="mt-0.5 text-lg">◷</span><span><strong className="block">Período extra</strong><span className="text-text-muted">Esta informação será considerada ao gerar novas escalas.</span></span></div> : null}
      {editing ? <ProfessionalSelect label="Profissional" required value={form.substitutoId} onChange={(value) => set('substitutoId', value)} professionals={eligibleProfessionals} /> : null}
      <FieldSelect label="Motivo" required value={form.motivo} onChange={(value) => set('motivo', value)}><option value="">Selecione o motivo</option>{reasons.map(([value, label]) => <option key={value} value={value}>{value === 'ferias' ? 'Cobertura de férias' : label}</option>)}</FieldSelect>
      {form.motivo !== 'reforco' ? <>
        <ProfessionalSelect label="Quem será coberto" required value={form.cobertoId ?? ''} onChange={(value) => set('cobertoId', value)} professionals={coverageProfessionals.map((person) => ({ id: person.id, name: person.nome, cpf: '', email: person.email ?? '', coren: person.coren ?? '', formation: person.formacao === 'enfermeiro' ? 'Enfemeiro' : 'Técnico', bond: person.tipoVinculo === 'rpa' ? 'RPA' : person.tipoVinculo === 'concursado' ? 'Concursado' : 'CLT', status: true }))} />
        {coverageLoading ? <p className="text-xs text-text-muted">Carregando profissionais escalados no dia…</p> : null}
        {coverageError ? <p role="alert" className="text-xs text-danger">{coverageError}</p> : null}
        {!coverageLoading && !coverageError && coverageProfessionals.length === 0 ? <p className="text-xs text-text-muted">Nenhum profissional desta função está escalado no dia e turno selecionados.</p> : null}
      </> : null}
      <div className="grid gap-5"><label className="block text-sm font-semibold text-text">Dia <span className="text-danger">*</span><select aria-label="Dia *" required value={Number(form.data.slice(-2)) || 1} onChange={(event) => set('data', `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(event.target.value).padStart(2, '0')}`)} className={compactClass}>{days.map((day) => <option key={day} value={day}>{String(day).padStart(2, '0')}</option>)}</select></label><FieldSelect label="Turno" required value={form.opcao} onChange={(value) => set('opcao', value as ExtraOption)}><option value="12d">Diurno · 07–19h</option><option value="12n">Noturno · 19–07h</option><option value="24h">24h · 07–07h</option></FieldSelect></div>
      <div className="grid gap-5"><FieldSelect label="Setor" required value={form.setorId} onChange={(value) => set('setorId', value)}><option value="">Selecione o setor</option>{sectors.map((sector) => <option key={sector.id} value={sector.id}>{sector.name}</option>)}</FieldSelect><FieldSelect label="Categoria" required value={form.funcao} onChange={(value) => set('funcao', value as ExtraInput['funcao'])}><option value="enfermeiro">Enfermeiro</option><option value="tecnico">Técnico</option></FieldSelect></div>
      {!editing ? <ProfessionalSelect label="Profissional" required value={form.substitutoId} onChange={(value) => set('substitutoId', value)} professionals={eligibleProfessionals} /> : null}
      <label className="block text-xs font-semibold text-text">Observação<textarea value={form.observacao ?? ''} onChange={(event) => set('observacao', event.target.value)} maxLength={500} rows={3} placeholder="Adicione um contexto para a coordenação" className="mt-3 min-h-20 w-full resize-none rounded-xl border border-border bg-white px-3.5 py-2.5 text-xs text-text outline-none transition placeholder:text-text-muted focus:border-primary focus:ring-2 focus:ring-primary/15" /></label>
      {!editing ? <p className="flex gap-3 rounded-xl bg-[#eef8e9] p-4 text-sm leading-relaxed text-primary"><span className="text-lg">✓</span><span><strong className="block">Escala publicada</strong><span className="text-text-muted">O extra será associado ao mês publicado e só será aplicado à escala após a revisão da coordenação.</span></span></p> : null}
    </form>
  </Drawer>
}

export function RpaDrawer({ onClose, onCreated, onError }: { onClose: () => void; onCreated: (professional: Professional) => Promise<void> | void; onError: (message: string) => void }) {
  return <RpaFormModal onClose={onClose} onCreated={onCreated} onError={onError} />
}
