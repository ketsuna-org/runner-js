/**
 * Compile le runner en binaire autonome (`bun run compile:<cible>`).
 *
 * Pourquoi un script plutôt que `bun build --compile` seul : `@snazzah/davey`
 * (chiffrement DAVE du vocal Discord) charge son binaire natif avec un
 * `require` calculé à l'exécution, que le bundler ne voit pas. Sans ce script
 * le binaire ne marche que s'il a un `node_modules` à côté de lui. Ici on
 * embarque le `.node` de la plateforme de compilation et on remplace
 * `@snazzah/davey` par un petit module qui le charge depuis le binaire.
 *
 * La compilation se fait sur chaque plateforme cible (c'est ce que fait la CI),
 * donc le paquet natif présent dans node_modules est le bon.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const outfile = process.argv[2];
if (!outfile) {
  console.error('usage: bun scripts/compile.ts <fichier-de-sortie>');
  process.exit(1);
}

function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return readFileSync('/usr/bin/ldd', 'utf8').includes('musl');
  } catch {
    return false;
  }
}

function daveyTarget(): string {
  const arch = process.arch;
  switch (process.platform) {
    case 'linux':
      return `linux-${arch}-${isMusl() ? 'musl' : 'gnu'}`;
    case 'win32':
      return `win32-${arch}-msvc`;
    case 'darwin':
      return `darwin-${arch}`;
    default:
      throw new Error(`plateforme non gérée: ${process.platform}`);
  }
}

const root = resolve(import.meta.dir, '..');
const target = daveyTarget();
const nativePackage = `@snazzah/davey-${target}`;
const nativeFile = join(root, 'node_modules', nativePackage, `davey.${target}.node`);
if (!existsSync(nativeFile)) {
  console.error(
    `Binaire natif introuvable: ${nativeFile}\nLance \`bun install\` sur cette plateforme (paquet optionnel ${nativePackage}).`,
  );
  process.exit(1);
}

const shimDir = join(root, 'build', 'davey-shim');
mkdirSync(shimDir, { recursive: true });
const shimPath = join(shimDir, 'davey.ts');
const relNative = nativeFile.replaceAll('\\', '/');
writeFileSync(
  shimPath,
  `import nativePath from ${JSON.stringify(relNative)} with { type: 'file' };
const holder: { exports: Record<string, unknown> } = { exports: {} };
process.dlopen(holder as never, nativePath);
const binding = holder.exports as any;
export default binding;
export const DAVE_PROTOCOL_VERSION = binding.DAVE_PROTOCOL_VERSION;
export const DAVESession = binding.DAVESession;
export const MediaType = binding.MediaType;
export const ProposalsOperationType = binding.ProposalsOperationType;
export const SigningKeyPair = binding.SigningKeyPair;
export const Codec = binding.Codec;
export const SessionStatus = binding.SessionStatus;
export const DEBUG = binding.DEBUG;
export const VERSION = binding.VERSION;
export const getLastError = binding.getLastError;
export const generateP256Keypair = binding.generateP256Keypair;
export const generateDisplayableCode = binding.generateDisplayableCode;
export const generateKeyFingerprint = binding.generateKeyFingerprint;
export const generatePairwiseFingerprint = binding.generatePairwiseFingerprint;
`,
);

mkdirSync(dirname(resolve(outfile)), { recursive: true });
const result = await Bun.build({
  entrypoints: [process.argv[3] ? resolve(process.argv[3]) : join(root, 'src/index.ts')],
  minify: true,
  compile: { outfile: resolve(outfile) },
  plugins: [
    {
      name: 'embed-davey',
      setup(build) {
        build.onResolve({ filter: /^@snazzah\/davey$/ }, () => ({ path: shimPath }));
      },
    },
  ],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`ok: ${outfile} (davey ${target} embarqué)`);
