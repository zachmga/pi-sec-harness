import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function writeLocalConfig({
  harnessRoot = root,
  outputPath = path.join(harnessRoot, ".codex", "config.toml"),
} = {}) {
  const serverPath = path.resolve(harnessRoot, "src", "mcp-server.mjs");
  if (!fs.existsSync(serverPath)) throw new Error("Harness MCP server is missing");
  const template = fs.readFileSync(path.join(harnessRoot, ".codex", "config.example.toml"), "utf8");
  if (!template.includes('"@HARNESS_SERVER@"')) throw new Error("Config template is missing its server placeholder");
  const content = template.replace('"@HARNESS_SERVER@"', JSON.stringify(serverPath.replaceAll("\\", "/")));
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  // Keep existing user configuration intact, including on repeated setup.
  fs.writeFileSync(outputPath, content, { encoding: "utf8", flag: "wx" });
  return outputPath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const configPath = writeLocalConfig();
    console.log(`Created ${configPath}`);
    console.log("For use from another project, merge this MCP block into that project's Codex configuration.");
  } catch (error) {
    console.error(error.code === "EEXIST"
      ? "Configuration already exists. It was preserved. Review .codex/config.example.toml for available settings."
      : error.message);
    process.exitCode = 1;
  }
}
