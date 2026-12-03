import { CalendarDays, ArrowLeftRight, Users, Building2 } from '../../components/icons'
import backgroundLogin from '../../assets/backgroundLogin.png'
import logo from '../../assets/logo.png'

type LandingPageProps = {
  onEnter: () => void
}

type Feature = {
  icon: React.ReactNode
  title: string
  description: string
}

const FEATURES: Feature[] = [
  {
    icon: <CalendarDays size={22} />,
    title: 'Escalas automáticas',
    description: 'Gere escalas mensais respeitando cargas de trabalho, vínculos e restrições de cada profissional.',
  },
  {
    icon: <ArrowLeftRight size={22} />,
    title: 'Trocas de plantão',
    description: 'Profissionais solicitam trocas diretamente pelo sistema. A coordenação aprova com um clique.',
  },
  {
    icon: <CalendarDays size={22} />,
    title: 'Google Agenda',
    description: 'Plantões sincronizados automaticamente com o Google Agenda de cada profissional.',
  },
  {
    icon: <Users size={22} />,
    title: 'Gestão de equipe',
    description: 'Controle de profissionais, setores, férias, afastamentos e disponibilidade em um só lugar.',
  },
]

export function LandingPage({ onEnter }: LandingPageProps) {
  return (
    <div className="min-h-screen bg-[#fafaf7] font-[Inter,ui-sans-serif,system-ui,sans-serif] text-[#252925]">

      {/* Hero */}
      <section
        className="relative flex min-h-[520px] items-center justify-center overflow-hidden bg-[#064b2c] bg-cover bg-center sm:min-h-[600px]"
        style={{ backgroundImage: `url(${backgroundLogin})` }}
      >
        <div className="absolute inset-0 bg-[#064b2c]/65" />
        <div className="relative z-10 mx-auto max-w-3xl px-6 py-20 text-center sm:px-8">
          <div className="mb-6 flex flex-col items-center gap-3">
            <img src={logo} alt="NurseFlow" className="h-16 w-auto" />
            <span className="text-xs font-semibold uppercase tracking-[0.14em] text-[#a8d5a2]">
              Escalas que cuidam
            </span>
          </div>
          <h1 className="text-[clamp(2rem,5vw,3.25rem)] font-bold leading-[1.15] tracking-[-0.03em] text-white">
            Gestão de escalas de enfermagem simples e eficiente
          </h1>
          <p className="mx-auto mt-5 max-w-xl text-[clamp(1rem,2vw,1.125rem)] leading-relaxed text-[#c8e6c9]">
            Organize plantões, valide conflitos, gerencie trocas e mantenha toda a equipe sincronizada — tudo em um sistema feito para hospitais.
          </p>
          <div className="mt-8">
            <button
              onClick={onEnter}
              className="rounded-[12px] bg-[#2f7d32] px-8 py-3 text-[15px] font-semibold text-white shadow-[0_4px_16px_rgba(30,92,40,0.35)] transition-all hover:bg-[#286b2b] hover:-translate-y-px active:scale-95"
            >
              Acessar o sistema
            </button>
          </div>
        </div>
      </section>

      {/* Features */}
      <section className="mx-auto max-w-6xl px-6 py-20 sm:px-8">
        <div className="mb-12 text-center">
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.12em] text-[#2f7d32]">
            Funcionalidades
          </p>
          <h2 className="text-[clamp(1.5rem,3vw,2rem)] font-bold tracking-[-0.03em] text-[#252925]">
            Tudo que a coordenação precisa
          </h2>
        </div>

        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {FEATURES.map((feature) => (
            <div
              key={feature.title}
              className="rounded-[16px] border border-[#e4e8e1] bg-white p-6 shadow-[0_8px_24px_rgba(22,29,24,0.06)]"
            >
              <div className="mb-4 flex h-10 w-10 items-center justify-center rounded-[10px] bg-[#f1f5ec] text-[#2f7d32]">
                {feature.icon}
              </div>
              <h3 className="mb-2 text-[15px] font-semibold tracking-tight text-[#252925]">
                {feature.title}
              </h3>
              <p className="text-[13.5px] leading-relaxed text-[#747a73]">
                {feature.description}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* CTA bottom */}
      <section className="bg-[#f1f5ec]">
        <div className="mx-auto max-w-2xl px-6 py-16 text-center sm:px-8">
          <Building2 size={32} className="mx-auto mb-4 text-[#2f7d32]" />
          <h2 className="text-[clamp(1.25rem,2.5vw,1.75rem)] font-bold tracking-[-0.03em] text-[#252925]">
            Pronto para organizar os plantões?
          </h2>
          <p className="mt-3 text-[15px] leading-relaxed text-[#747a73]">
            Acesse com suas credenciais e comece a usar o NurseFlow agora mesmo.
          </p>
          <button
            onClick={onEnter}
            className="mt-6 rounded-[12px] bg-[#2f7d32] px-8 py-3 text-[15px] font-semibold text-white shadow-[0_4px_16px_rgba(30,92,40,0.25)] transition-all hover:bg-[#286b2b] hover:-translate-y-px active:scale-95"
          >
            Entrar no sistema
          </button>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-[#e4e8e1] bg-white px-6 py-6 text-center text-[13px] text-[#747a73]">
        <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
          <span>© 2025 NurseFlow</span>
          <a
            href="/politica-de-privacidade.html"
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-[#2f7d32]"
          >
            Política de Privacidade
          </a>
        </div>
      </footer>
    </div>
  )
}
