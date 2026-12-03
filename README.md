# NurseFlow

## Acessar aplicação

| Serviço | Endereço |
| --- | --- |
| Frontend | [nurseflow-frontend.onrender.com](https://nurseflow-frontend.onrender.com) |
| API | [nurseflow-api.onrender.com](https://nurseflow-api.onrender.com) |
| Otimizador | [nurseflow-optimizer.onrender.com](https://nurseflow-optimizer.onrender.com) |

O NurseFlow é um sistema web de apoio à gestão da equipe de enfermagem de um hospital. Ele reúne em um só lugar o cadastro de profissionais e setores, as regras de trabalho, a disponibilidade de cada pessoa e todo o ciclo das escalas de plantão, substituindo controles manuais por informações consistentes e rastreáveis.

A Coordenação define o quantitativo mínimo por setor, as cargas de plantão por vínculo (concursado, CLT e RPA) e os limites de trocas e extras. Com esses dados, o sistema gera a escala mensal automaticamente, respeitando descansos obrigatórios, férias, ausências e indisponibilidades, e aponta as vagas que ficarem sem cobertura. A escala também pode ser montada ou ajustada manualmente, e passa por revisão e validação antes de ser publicada.

O acesso é controlado por perfil:

| Perfil | O que pode fazer |
| --- | --- |
| **Coordenação** | Gerenciar profissionais, setores, configurações e restrições; gerar, editar, validar, publicar e exportar escalas; decidir sobre trocas e acompanhar extras e histórico |
| **Enfermeiro** e **Técnico** | Consultar os próprios plantões e a escala geral publicada, solicitar e responder trocas, receber notificações e sincronizar plantões com o Google Agenda |

**Principais funcionalidades**

- Login por perfil, bloqueio temporário após tentativas inválidas e recuperação de senha.
- Cadastro de profissionais, com importação e exportação por planilha.
- Setores com quantitativo mínimo de enfermeiros e técnicos.
- Geração automática de escalas, com publicação versionada e exportação em PDF ou ZIP.
- Trocas de plantão, controle de extras, notificações e histórico.

## Estrutura do projeto

| Pasta | Conteúdo |
| --- | --- |
| `front-end/` | React 19, Vite, TypeScript |
| `back-end/` | API NestJS + MongoDB ([detalhes](back-end/README.md)) |
| `optimizer/` | Geração de escalas com FastAPI + OR-Tools ([detalhes](optimizer/README.md)) |
| `db/` | Docker Compose do MongoDB e do otimizador para desenvolvimento |
| `docs/` | Requisitos, arquitetura e diagramas |

## Pré-requisitos

- Node.js 24 ou superior e npm 10 ou superior
- Docker com Compose v2, em execução

## Rodar em desenvolvimento

Todos os comandos são executados na raiz do repositório.

**1. Instale as dependências** (também cria `back-end/.env`, se não existir):

```bash
npm run setup
```

**2. Configure o `back-end/.env`:**

| Variável | O que definir |
| --- | --- |
| `MONGODB_URI` | Manter `mongodb://localhost:27017/nurseflow` |
| `JWT_SECRET` | Chave aleatória com 16 caracteres ou mais: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"` |
| `SEED_COORDENACAO_NOME`, `_EMAIL`, `_CPF`, `_SENHA` | Primeira conta da Coordenação (CPF válido, senha de 8 a 72 caracteres) |
| `DEMO_SEED_ENABLED` | `true` para criar dados fictícios |
| `DEMO_ADMIN_PASSWORD`, `DEMO_PRO_PASSWORD` | Senhas das contas fictícias (8 a 72 caracteres) |

As demais variáveis estão explicadas em [back-end/.env.example](back-end/.env.example).

**3. Prepare o banco** (somente na primeira vez):

```bash
npm run db:up
npm run db:setup
```

**4. Inicie a aplicação:**

```bash
npm run dev
```

| Serviço | Endereço |
| --- | --- |
| Frontend | http://localhost:5173 |
| API | http://localhost:3000 |
| Swagger | http://localhost:3000/docs |
| Otimizador | http://localhost:8000/docs |

**Login de demonstração:** `admin@nurseflow.test` (Coordenação, senha `DEMO_ADMIN_PASSWORD`) ou `<nome>@nurseflow.test`, como `ana@nurseflow.test` (Enfermeiro) e `daniela@nurseflow.test` (Técnico), com a senha `DEMO_PRO_PASSWORD`. Selecione no login o perfil da conta.

## Comandos principais

| Comando | O que faz |
| --- | --- |
| `npm run dev` | Sobe o banco, aplica as migrations e inicia API e frontend |
| `npm run dev:back` | Inicia somente a API |
| `npm run dev:front` | Inicia somente o frontend |
| `npm run db:up` | Sobe o MongoDB e o otimizador |
| `npm run db:down` | Para o MongoDB e o otimizador (mantém os dados) |
| `npm run db:migrate` | Aplica as migrations pendentes |
| `npm run db:seed` | Cria a conta da Coordenação e os dados de demonstração |
| `npm run db:setup` | `db:migrate` seguido de `db:seed` |
| `npm --prefix back-end run build` | Build da API |
| `npm --prefix front-end run build` | Build do frontend |
| `npm --prefix back-end run lint:check` | Lint da API |
| `npm --prefix front-end run lint` | Lint do frontend |

## Testes

```bash
npm test              # tudo: unitários e depois sistêmicos
npm run test:unit     # somente os unitários
npm run test:system   # somente os sistêmicos
```

| Comando | Grupo | O que roda |
| --- | --- | --- |
| `npm run test:back` | Unitários | Back-end (Jest) |
| `npm run test:front` | Unitários | Frontend (Vitest) |
| `npm run test:system` | Sistêmicos | API completa (Jest + Supertest, em `back-end/test/`) |
| `npm run test:optimizer` | À parte | Otimizador (pytest em container Python) |

Para rodar apenas um arquivo, informe parte do nome:

```bash
npm --prefix back-end test -- montar-problema
npm --prefix back-end run test:e2e -- trocas
npm --prefix front-end test -- ScalePage
```

- Rode `npm run setup` antes da primeira execução.
- `test:optimizer` não faz parte de `npm test`; rode-o separadamente, com o Docker em execução.
- Os testes do back-end usam um MongoDB em memória, baixado na primeira execução (requer internet).
- Os grupos rodam em sequência e param no primeiro que falhar.
- Nos testes sistêmicos o otimizador é simulado; a integração real entre a API e o otimizador não tem teste automatizado.

## Rodar tudo com Docker

Sobe MongoDB, otimizador, API e frontend em containers.

**1. Crie o `.env` na raiz:**

```bash
cp .env.example .env
```

Altere `MONGO_ROOT_PASSWORD`, `JWT_SECRET` e as senhas `SEED_COORDENACAO_SENHA`, `DEMO_ADMIN_PASSWORD` e `DEMO_PRO_PASSWORD`. A `MONGODB_URI` deve usar o host `mongo` e a mesma senha de `MONGO_ROOT_PASSWORD`. Em produção, use `DEMO_SEED_ENABLED=false`.

**2. Crie a chave interna do MongoDB** (somente na primeira vez):

```bash
node -e "const fs=require('fs');fs.mkdirSync('.secrets',{recursive:true});fs.writeFileSync('.secrets/mongo-keyfile',require('crypto').randomBytes(512).toString('base64'),{mode:0o400})"
```

No Linux, entregue o arquivo ao usuário do container: `sudo chown 999:999 .secrets/mongo-keyfile`.

**3. Suba os containers:**

```bash
docker compose up --build -d
docker compose exec backend npm run seed:coordenacao   # conta da Coordenação definida no .env
```

Frontend em http://localhost:8080 e API em http://localhost:3000.

```bash
docker compose ps                  # estado dos serviços
docker compose logs -f backend     # logs
docker compose down                # para tudo e mantém os dados
docker compose down -v             # para tudo e APAGA o banco
```

## Google Agenda (opcional)

Permite que Enfermeiros e Técnicos enviem os próprios plantões publicados para o Google Agenda.

1. No [Google Cloud Console](https://console.cloud.google.com/), ative a **Google Calendar API** e configure a tela de consentimento OAuth com o escopo `.../auth/calendar.events` (em modo de teste, cadastre os usuários de teste).
2. Crie um ID de cliente OAuth do tipo **Aplicativo da Web** e autorize a URI de redirecionamento:
   - desenvolvimento: `http://localhost:3000/integracoes/google-agenda/callback`
   - Docker: `http://localhost:8080/api/integracoes/google-agenda/callback`
3. No `.env` usado (`back-end/.env` ou o da raiz), preencha as quatro variáveis juntas: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` e `GOOGLE_TOKEN_ENCRYPTION_KEY` (gere com `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`).

## Problemas comuns

| Sintoma | O que fazer |
| --- | --- |
| API não conecta ao MongoDB | Rode `npm run db:up`; fora do Docker, a `MONGODB_URI` usa `localhost`, não `mongo` |
| Erro de validação do MongoDB ou índices ausentes | `npm run db:migrate` e reinicie a API |
| Não há usuário para entrar | `npm run db:seed` |
| Porta em uso (3000, 5173, 8000, 8080, 27017) | Encerre o processo que usa a porta |
