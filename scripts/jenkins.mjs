// Runs Jenkins on this computer. The first run downloads Jenkins, Java 21 and the plugins.
//   npm run jenkins       Ctrl+C stops it
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const DOWNLOADS = {
  'jenkins.war': {
    url: 'https://get.jenkins.io/war-stable/2.580.3/jenkins.war',
    sha256: '39f69dbd41d78b050183684f81e2eb581bf032ed1c529e5d8fa8884b5fd062e2',
  },
  'jre.zip': {
    url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jre_x64_windows_hotspot_21.0.13.1_2.zip',
    sha256: 'e15ee1e54a5a3b38027a09cedfa87bc3348d7dd3ce50866dd3d9671d7fffc6c1',
  },
  'plugin-manager.jar': {
    url: 'https://github.com/jenkinsci/plugin-installation-manager-tool/releases/download/2.17.0/jenkins-plugin-manager-2.17.0.jar',
    sha256: '791f4b82363b6ee5686c180cb203237b4452d25154102caa3c960d662714f497',
  },
};

const root = fileURLToPath(new URL('..', import.meta.url));
const env = { ...(existsSync(join(root, '.env')) ? parseEnv(readFileSync(join(root, '.env'), 'utf8')) : {}), ...process.env };
for (const name of ['JENKINS_DIR', 'VERCEL_PROJECT', 'VERCEL_SCOPE', 'WEB_ORIGIN']) {
  if (!env[name]) { console.error(`Set ${name} in .env first (see .env.example).`); process.exit(1); }
}
const dir = resolve(env.JENKINS_DIR);
const port = env.JENKINS_PORT || '8090';
const at = (...p) => join(dir, ...p);
for (const d of ['home', 'secrets', 'tmp']) mkdirSync(at(d), { recursive: true });

for (const [name, { url, sha256 }] of Object.entries(DOWNLOADS)) {
  if (existsSync(at(name))) continue;
  console.log(`Downloading ${name}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const part = at(`${name}.part`), hash = createHash('sha256');
  await pipeline(Readable.fromWeb(res.body), async function* (chunks) { for await (const c of chunks) { hash.update(c); yield c; } }, createWriteStream(part));
  if (hash.digest('hex') !== sha256) { rmSync(part); throw new Error(`${name} does not match its checksum`); }
  renameSync(part, at(name));
}
if (!existsSync(at('jre'))) {
  mkdirSync(at('jre.part'), { recursive: true });
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', at('jre.zip'), '-C', at('jre.part')]);
  renameSync(at('jre.part', readdirSync(at('jre.part'))[0]), at('jre'));
  rmSync(at('jre.part'), { recursive: true });
}
const java = at('jre', 'bin', 'java.exe');
if (!existsSync(at('home', 'plugins'))) {
  console.log('Downloading plugins');
  execFileSync(java, ['-jar', at('plugin-manager.jar'), '--war', at('jenkins.war'), '--plugin-file', join(root, 'jenkins', 'plugins.txt'), '--plugin-download-directory', at('plugins.part')], { stdio: ['ignore', 'ignore', 'inherit'] });
  renameSync(at('plugins.part'), at('home', 'plugins'));
}
const password = at('secrets', 'JENKINS_ADMIN_PASSWORD');
if (!existsSync(password)) writeFileSync(password, randomBytes(12).toString('base64url'));

console.log(`Jenkins     http://localhost:${port}   user admin, password in ${password}`);
const child = spawn(java, [
  `-Djava.io.tmpdir=${at('tmp')}`, '-Djenkins.install.runSetupWizard=false', '-jar', at('jenkins.war'),
  '--httpListenAddress=127.0.0.1', `--httpPort=${port}`, `--webroot=${at('war')}`, `--pluginroot=${at('plugins-unpacked')}`,
], {
  stdio: 'inherit',
  env: {
    ...process.env,
    JENKINS_HOME: at('home'), JENKINS_PORT: port, SECRETS: at('secrets'), CASC_JENKINS_CONFIG: join(root, 'jenkins', 'casc.yaml'),
    REPO_URL: env.REPO_URL || execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim(),
    VERCEL_PROJECT: env.VERCEL_PROJECT, VERCEL_SCOPE: env.VERCEL_SCOPE, WEB_ORIGIN: env.WEB_ORIGIN,
    TMP: at('tmp'), TEMP: at('tmp'), npm_config_cache: at('npm-cache'),
  },
});
process.on('SIGINT', () => { /* Ctrl+C reaches Jenkins as well; wait for it to finish */ });
child.on('exit', (code) => process.exit(code ?? 0));
