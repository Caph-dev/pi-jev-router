/**
 * Runs strict TypeScript typechecking over `extensions/` using either local `node_modules`
 * or the installed `pi` host package + TypeScript compiler.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function firstExisting(candidates) {
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	return undefined;
}

function commandOutput(command, args) {
	try {
		return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
}

function findGlobalRoot() {
	return commandOutput("npm", ["root", "-g"]);
}

function findPiPackageFromBin() {
	const bin = commandOutput(process.platform === "win32" ? "where" : "which", ["pi"]);
	if (!bin) return undefined;
	try {
		const target = realpathSync(bin.split(/\r?\n/)[0]);
		let current = dirname(target);
		for (let i = 0; i < 6; i++) {
			if (existsSync(join(current, "dist", "index.d.ts")) && existsSync(join(current, "package.json"))) {
				return current;
			}
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function findPiPackageFromEnv() {
	const entry = process.env.PI_ROUTER_HOST_MODULE;
	if (!entry) return undefined;
	let current = dirname(resolve(entry));
	for (let i = 0; i < 5; i++) {
		if (existsSync(join(current, "dist", "index.d.ts")) && existsSync(join(current, "package.json"))) {
			return current;
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return undefined;
}

const globalRoot = findGlobalRoot();
const agentNpm = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "npm", "node_modules");

const tscPath = firstExisting([
	process.env.TSC_BIN,
	join(repoRoot, "node_modules", "typescript", "lib", "tsc.js"),
	globalRoot ? join(globalRoot, "typescript", "lib", "tsc.js") : undefined,
	join(agentNpm, "typescript", "lib", "tsc.js"),
]);

if (!tscPath) {
	console.error("typecheck: could not find TypeScript (tsc.js). Install typescript or set TSC_BIN.");
	process.exit(1);
}

const piPackage = firstExisting([
	findPiPackageFromEnv(),
	join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent"),
	globalRoot ? join(globalRoot, "@earendil-works", "pi-coding-agent") : undefined,
	findPiPackageFromBin(),
]);

if (!piPackage) {
	console.error("typecheck: could not find @earendil-works/pi-coding-agent types. Install pi or set PI_ROUTER_HOST_MODULE.");
	process.exit(1);
}

const localPiAi = firstExisting([
	join(piPackage, "node_modules", "@earendil-works", "pi-ai", "dist", "index.d.ts"),
	join(repoRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "index.d.ts"),
	globalRoot ? join(globalRoot, "@earendil-works", "pi-ai", "dist", "index.d.ts") : undefined,
]);

const localPiAgentCore = firstExisting([
	join(piPackage, "node_modules", "@earendil-works", "pi-agent-core", "dist", "index.d.ts"),
	join(repoRoot, "node_modules", "@earendil-works", "pi-agent-core", "dist", "index.d.ts"),
	globalRoot ? join(globalRoot, "@earendil-works", "pi-agent-core", "dist", "index.d.ts") : undefined,
]);

const typeRoots = [
	join(repoRoot, "node_modules", "@types"),
	join(piPackage, "node_modules", "@types"),
	join(agentNpm, "@types"),
	globalRoot ? join(globalRoot, "@types") : undefined,
].filter((dir) => dir && existsSync(dir));

const paths = {
	"@earendil-works/pi-coding-agent": [join(piPackage, "dist", "index.d.ts")],
	...(localPiAi ? { "@earendil-works/pi-ai": [localPiAi] } : {}),
	...(localPiAgentCore ? { "@earendil-works/pi-agent-core": [localPiAgentCore] } : {}),
};

const tempDir = mkdtempSync(join(tmpdir(), "pi-jev-router-typecheck-"));
const tempConfig = join(tempDir, "tsconfig.json");
try {
	writeFileSync(
		tempConfig,
		JSON.stringify(
			{
				extends: join(repoRoot, "tsconfig.json"),
				compilerOptions: {
					paths,
					...(typeRoots.length > 0 ? { typeRoots } : {}),
				},
				include: [join(repoRoot, "extensions", "**", "*.ts")],
			},
			null,
			2,
		),
	);
	const result = spawnSync(process.execPath, [tscPath, "--project", tempConfig], {
		stdio: "inherit",
	});
	process.exit(result.status ?? 1);
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
