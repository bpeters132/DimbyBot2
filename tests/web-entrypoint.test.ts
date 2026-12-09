import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../web-entrypoint.sh")

/**
 * Runs the entrypoint's listen setup and prints HOSTNAME.
 * Stops before `exec node` so the test does not need the standalone server.
 */
function listenHostname(preset: string): string {
    const source = readFileSync(script, "utf8")
    const setup = source.replace(
        /if \[ -f \/app\/server\.js \]; then[\s\S]*$/,
        'printf "%s" "$HOSTNAME"\n'
    )
    const result = spawnSync("sh", ["-c", setup], {
        encoding: "utf8",
        env: {
            PATH: process.env.PATH ?? "",
            HOSTNAME: preset,
            PORT: "3000",
        },
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
}

describe("web-entrypoint listen address", () => {
    it("binds 0.0.0.0 when Docker already set HOSTNAME to the container id", () => {
        assert.equal(listenHostname("8f3563f33874"), "0.0.0.0")
    })
})
