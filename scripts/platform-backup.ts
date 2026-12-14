import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runBackup, verifyBackupRoundtrip, type LinkedPlatformBackup } from "../src/lib/backups";
import { runCommand } from "../src/lib/updates/process";
import { githubBackupToken } from "./backup-github-app";

export type BackupService = { repository: string | null; commit: string | null; root: string | null; requirePackageJson?: boolean };
type GitSource = {
  repository: string;
  transport: "ssh" | "https" | "github-app";
  directory?: string;
  checkout?: boolean;
  accessToken?: string;
};
export type BackupDatabase = {
  file: string;
  windowsClient: number;
  requiredTables: string[];
} & ({
  environment: () => NodeJS.ProcessEnv;
  dumpOptions?: string[];
} | {
  capture: (archive: string) => Promise<void>;
  allowEmpty: boolean;
});

type Dump = { file: string; tableDataEntries: number };

// PostgreSQL diagnostics may contain hosts, roles and table names. Only emit
// fixed labels, even if a provider returns a connection string as an error.
const dumpErrors = [
  { pattern: /password authentication failed|no password supplied|tenant or user not found/i, message: "Export PostgreSQL refusé par le serveur. Vérifier le compte de sauvegarde." },
  { pattern: /permission denied|must be owner|insufficient privilege/i, message: "Droits de lecture insuffisants pour l’export PostgreSQL." },
  { pattern: /certificate verify failed|root certificate|SSL certificate/i, message: "Certificat PostgreSQL non vérifié." },
  { pattern: /connection timed out|timeout expired|connection refused|could not translate host name|server closed the connection/i, message: "Connexion à PostgreSQL indisponible pendant l’export." },
  { pattern: /server version mismatch/i, message: "Version du client pg_dump incompatible avec le serveur." },
  { pattern: /lock timeout/i, message: "Une table est restée verrouillée pendant l’export PostgreSQL." },
];

export function backupDiagnostic(error: unknown) {
  const reason = error instanceof Error ? error.message : "";
  if (dumpErrors.some(entry => entry.message === reason)) return reason;
  if (reason.startsWith("L’étape pg_dump ")) return "Échec de l’export PostgreSQL.";
  if (reason.startsWith("L’étape pg_restore ") || reason.startsWith("Données attendues absentes")) return "Export PostgreSQL non vérifié.";
  if (reason.startsWith("L’étape python3 ")) return "Échec de la création de l’archive.";
  if (reason === "Créneau occupé.") return reason;
  if (reason === "Production ou configuration modifiée.") return reason;
  return "Échec technique";
}

export type BackupProfile<T extends BackupService> = {
  projectId: string;
  linkedSource?: LinkedPlatformBackup;
  name: string;
  inventory: () => Promise<T[]>;
  assertLinked?: () => Promise<void>;
  sameInventory?: (before: T[], after: T[]) => boolean;
  git: GitSource | GitSource[];
  databases: BackupDatabase[];
  manifest: (services: T[], sources: Record<string, string>, dumps: Dump[]) => object;
};

export async function archiveSources(folder: string, services: BackupService[], source: GitSource, index = 0) {
  const commits = new Map<string, BackupService[]>();
  for (const service of services) {
    if (!service.commit) throw new Error("Commit déployé manquant pour un service Git.");
    if (!/^[0-9a-f]{40}$/.test(service.commit) || service.repository !== source.repository || service.root === null) {
      throw new Error("Source Git différente du périmètre qualifié.");
    }
    const deployed = commits.get(service.commit);
    if (deployed) deployed.push(service);
    else commits.set(service.commit, [service]);
  }
  if (!commits.size) throw new Error("Aucune source Git de production vérifiable.");

  const directory = source.directory ?? join(folder, "source-" + index + ".git");
  const git = (args: string[], acceptedExitCodes?: number[], env?: NodeJS.ProcessEnv) => runCommand("git", [
    "--no-replace-objects", ...(source.checkout ? [] : ["--git-dir", directory]), ...args,
  ], { timeout: 180_000, acceptedExitCodes, env });
  if (!source.checkout && !source.directory) await git(["init", "--bare"]);
  const remote = (source.transport === "ssh" ? "ssh://git@github.com/" : "https://github.com/") + source.repository + ".git";
  const archives: Record<string, string> = {};
  let fetchEnvironment: NodeJS.ProcessEnv | undefined;
  for (const [commit, deployed] of commits) {
    const local = (await git(["rev-parse", "--verify", "--quiet", commit + "^{commit}"], [0, 1])).trim();
    if (local && local !== commit) throw new Error("La référence Git ne désigne pas un commit.");
    if (!local && !source.directory) {
      if (source.transport === "github-app" && !fetchEnvironment) {
        const token = source.accessToken ?? await githubBackupToken(source.repository);
        fetchEnvironment = {
          NODE_ENV: "production", PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.followRedirects", GIT_CONFIG_VALUE_0: "false",
          GIT_CONFIG_KEY_1: "http.https://github.com/.extraHeader",
          GIT_CONFIG_VALUE_1: "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64"),
        };
      }
      await git(["fetch", "--quiet", "--no-tags", "--depth=1", remote, commit], undefined, fetchEnvironment);
    }
    if ((await git(["rev-parse", "--verify", commit + "^{commit}"])).trim() !== commit) {
      throw new Error("Commit de production introuvable.");
    }
    for (const service of deployed) {
      const root = (service.root ?? "").replace(/^\/+|\/+$/g, "");
      if (/[\\\x00-\x1f]/.test(root) || root.split("/").some(part => part === ".." || part === ".")) {
        throw new Error("Racine Git de production invalide.");
      }
      if (service.requirePackageJson !== false) {
        await git(["cat-file", "-e", commit + ":" + [root, "package.json"].filter(Boolean).join("/")]);
      } else if (root && (await git(["cat-file", "-t", commit + ":" + root])).trim() !== "tree") {
        throw new Error("La racine du déploiement n’existe pas dans le commit.");
      }
    }
    const modes = await git(["ls-tree", "-r", "--format=%(objectmode)", commit]);
    const lfs = await git(["grep", "-l", "-E", "^version https://git-lfs[.]github[.]com/spec/v1$", commit, "--"], [0, 1]);
    if (modes.split(/\s+/).includes("160000") || lfs.trim()) {
      throw new Error("Les sous-modules ou fichiers Git LFS demandent une collecte dédiée.");
    }
    if (deployed.some(service => service.requirePackageJson === false)) {
      const transforms = await git(["grep", "-l", "-E", "export-(ignore|subst)", commit, "--", ".gitattributes", ":(glob)**/.gitattributes"], [0, 1]);
      if (transforms.trim()) throw new Error("Le dépôt contient des règles Git qui altèrent le contenu de l’archive.");
    }
    const filename = "app-" + commit + ".tar.gz";
    await git(["archive", "--format=tar.gz", "--output=" + join(folder, filename), commit]);
    archives[commit] = filename;
  }
  return archives;
}

export async function captureDatabase(folder: string, database: BackupDatabase, environment?: NodeJS.ProcessEnv): Promise<Dump> {
  const windows = process.platform === "win32";
  const archive = join(folder, database.file);
  const output = windows
    ? (await runCommand("wsl.exe", ["-d", "Debian", "--", "wslpath", "-a", archive.replaceAll("\\", "/")], { timeout: 10_000 })).trim()
    : archive;
  const postgres = (tool: string, args: string[], timeout: number, env?: NodeJS.ProcessEnv) => windows
    ? runCommand("wsl.exe", ["-d", "Debian", "--", "/usr/lib/postgresql/" + database.windowsClient + "/bin/" + tool, ...args], { env, timeout })
    : runCommand(tool, args, { env, timeout, errorPatterns: tool === "pg_dump" ? dumpErrors : undefined });
  if ("capture" in database) await database.capture(archive);
  else await postgres("pg_dump", [
    "--no-password", "--format=custom", "--lock-wait-timeout=10s", ...(database.dumpOptions ?? []), "--file=" + output,
  ], 20 * 60_000, environment);
  const toc = await postgres("pg_restore", ["--list", output], 30_000);
  const tables = toc.split(/\r?\n/).filter(line => /^\d+; \d+ \d+ TABLE DATA /.test(line));
  if ((!tables.length && !("allowEmpty" in database && database.allowEmpty)) ||
      database.requiredTables.some(table => !tables.some(line => line.includes(" TABLE DATA " + table + " ")))) {
    throw new Error("Données attendues absentes du dump PostgreSQL.");
  }
  await postgres("pg_restore", ["--exit-on-error", "--file=/dev/null", output], 10 * 60_000);
  return { file: database.file, tableDataEntries: tables.length };
}

export async function runPlatformBackup<T extends BackupService>(profile: BackupProfile<T>, args: string[]) {
  const automatic = args.length === 1 && ["--automatic", "--automatic-verify", "--verify-r2"].includes(args[0]);
  const verify = args.length === 1 && ["--verify", "--automatic-verify"].includes(args[0]);
  const assertLinked = automatic ? profile.assertLinked : undefined;
  if (automatic && !assertLinked) throw new Error("Contrôle du lien automatique manquant.");
  async function collect(folder: string, output: string) {
    await assertLinked?.();
    const files = profile.databases.map(database => database.file);
    if (!files.length || new Set(files).size !== files.length ||
        files.some(file => !/^database(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?\.dump$/.test(file))) {
      throw new Error("Noms des dumps PostgreSQL invalides ou en double.");
    }
    const services = await profile.inventory();
    const databases = profile.databases.map(database => ({ database, env: "environment" in database ? database.environment() : undefined }));
    const local = databases.flatMap(({ env }) => env ? [env] : []);
    const identities = new Set(local.map(env => JSON.stringify([
      env.PGHOSTADDR || env.PGHOST, env.PGPORT || "5432", env.PGDATABASE,
    ])));
    if (identities.size !== local.length) throw new Error("Une base PostgreSQL est déclarée plusieurs fois.");
    const repositories = Array.isArray(profile.git) ? profile.git : [profile.git];
    if (services.some(service => service.repository && !repositories.some(repo => repo.repository === service.repository))) {
      throw new Error("Une source Git de production manque dans le périmètre.");
    }
    const sources: Record<string, string> = {};
    for (const [index, repo] of repositories.entries()) {
      Object.assign(sources, await archiveSources(folder, services.filter(service => service.repository === repo.repository), repo, index));
    }
    const dumps: Dump[] = [];
    for (const { database, env } of databases) dumps.push(await captureDatabase(folder, database, env));
    if (!(profile.sameInventory ?? isDeepStrictEqual)(services, await profile.inventory())) {
      throw new Error("Le périmètre de production a changé pendant la sauvegarde.");
    }
    const manifest = profile.manifest(services, sources, dumps);
    await writeFile(join(folder, "deployment.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    await runCommand(process.platform === "win32" ? "python" : "python3", [
      "scripts/pack-git-backup.py", folder, output, ...Object.values(sources), ...files.flatMap(file => ["--database", file]),
    ], { timeout: 10 * 60_000 });
    await assertLinked?.();
    const summary = dumps.map(dump => dump.file + " (" + dump.tableDataEntries + " tables ou partitions)").join(", ");
    console.log("ZIP contrôlé pour " + profile.name + " : " + summary + ".");
  }

  if (args.length === 1 && args[0] === "--verify-r2") {
    console.log("Téléchargement R2 vérifié pour " + profile.name + " (" + await verifyBackupRoundtrip(collect) + " octets).");
    return true;
  }
  if (verify) {
    const scratch = process.env.VIGIE_BACKUP_SCRATCH_DIRECTORY;
    if (!scratch) throw new Error("Répertoire temporaire de vérification manquant.");
    const folder = await mkdtemp(join(resolve(scratch), ".platform-verify-"));
    try { await collect(folder, join(folder, "verify.zip")); }
    finally { await rm(folder, { recursive: true, force: true }); }
    return true;
  }
  if (args.length && !automatic) throw new Error("Argument de sauvegarde inconnu.");
  await assertLinked?.();
  const saved = await runBackup(profile.linkedSource ?? profile.projectId, collect);
  console.log(saved ? "ZIP publié pour " + profile.name + "." : "Le créneau possède déjà un ZIP vérifié ou réservé.");
  return saved;
}
