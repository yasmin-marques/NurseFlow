// Roda o pytest do otimizador em um container Python 3.12 (não exige Python instalado na máquina).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const pasta = fileURLToPath(new URL('../optimizer', import.meta.url));

const resultado = spawnSync(
  'docker',
  [
    'run', '--rm',
    '-v', `${pasta}:/w`,
    '-w', '/w',
    '-e', 'PYTHONDONTWRITEBYTECODE=1',
    'python:3.12-slim',
    'sh', '-c', 'pip install -q -r requirements-dev.txt && python -m pytest -q -p no:cacheprovider tests',
  ],
  { stdio: 'inherit' },
);

if (resultado.error) console.error('Não foi possível executar o Docker:', resultado.error.message);
process.exit(resultado.status ?? 1);
