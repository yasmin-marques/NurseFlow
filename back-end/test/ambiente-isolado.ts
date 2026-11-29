/**
 * Executado antes de cada suíte e2e (jest `setupFiles`).
 *
 * O `ConfigModule` lê o `.env` do diretório de trabalho e preenche as variáveis AINDA NÃO definidas. Sem este
 * isolamento, a máquina do desenvolvedor (banco, URL do otimizador, credenciais do Google...) vazaria para os
 * testes. Definir cada chave como vazia impede o preenchimento: a configuração trata vazio como "não informado",
 * e cada suíte define explicitamente o que precisa. `MONGODB_URI` vazia faz a aplicação falhar na inicialização
 * em vez de alcançar um banco real.
 */
const VARIAVEIS_DA_APLICACAO = [
  'MONGODB_URI',
  'JWT_SECRET',
  'JWT_EXPIRES_IN_SECONDS',
  'PORT',
  'CORS_ORIGINS',
  'LOGIN_MAX_ATTEMPTS',
  'LOGIN_LOCK_MINUTES',
  'PASSWORD_RESET_TTL_MINUTES',
  'PROFISSIONAL_SENHA_PADRAO',
  'RATE_LIMIT_WINDOW_MS',
  'RATE_LIMIT_MAX_REQUESTS',
  'RATE_LIMIT_IP_MAX_REQUESTS',
  'OPTIMIZER_URL',
  'OPTIMIZER_TIMEOUT_MS',
  'OPTIMIZER_TIME_LIMIT_SECONDS',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'GOOGLE_TOKEN_ENCRYPTION_KEY',
  'GOOGLE_SYNC_WORKER_ENABLED',
  'GOOGLE_SYNC_WORKER_INTERVAL_MS',
  'FRONTEND_URL',
];

// `OPTIMIZER_PYTHON` não entra na lista: é uma opção do próprio teste de contrato com o otimizador.
for (const nome of VARIAVEIS_DA_APLICACAO) process.env[nome] = '';
process.env.NODE_ENV = 'test';
