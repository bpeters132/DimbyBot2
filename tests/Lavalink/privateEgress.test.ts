import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const script = path.join(root, "Lavalink/block-private-egress.sh")

const stubHosts = "yt-cipher=172.18.0.5,invidious-companion=172.18.0.6,spotify-tokener=172.18.0.7"

function runEgress(args: string[], env: Record<string, string>) {
    return spawnSync("sh", [script, ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", ...env },
    })
}

function dryRun(env: Record<string, string> = {}) {
    return runEgress(["--dry-run"], {
        LAVALINK_PORT: "2333",
        LAVALINK_EGRESS_STUB_NAMESERVERS: "127.0.0.11",
        LAVALINK_EGRESS_STUB_RESOLVE: stubHosts,
        ...env,
    })
}

function lineIndex(output: string, needle: string): number {
    const index = output.split("\n").findIndex((line) => line.includes(needle))
    assert.ok(index >= 0, `missing rule: ${needle}`)
    return index
}

function serviceBlock(source: string, service: string): string {
    const lines = source.split("\n")
    const start = lines.findIndex((line) => line === `    ${service}:`)
    assert.ok(start >= 0, `missing service ${service}`)
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i] ?? ""
        if (/^    [a-z0-9-]+:$/.test(line) || (/^[a-z]/.test(line) && !line.startsWith(" "))) {
            end = i
            break
        }
    }
    return lines.slice(start, end).join("\n")
}

function networksOf(block: string): string[] {
    const lines = block.split("\n")
    const start = lines.findIndex((line) => line === "        networks:")
    assert.ok(start >= 0, block.slice(0, 80))
    const names: string[] = []
    for (let i = start + 1; i < lines.length; i++) {
        const match = /^            - ([A-Za-z0-9_-]+)\s*$/.exec(lines[i] ?? "")
        if (!match?.[1]) break
        names.push(match[1])
    }
    return names
}

describe("block-private-egress cidr", () => {
    const inside: Array<[string, string]> = [
        ["172.18.0.5", "172.16.0.0/12"],
        ["169.254.169.254", "169.254.0.0/16"],
        ["100.64.0.1", "100.64.0.0/10"],
        ["127.0.0.1", "127.0.0.0/8"],
        ["10.255.255.255", "10.0.0.0/8"],
        ["0.0.0.1", "0.0.0.0/8"],
        ["192.168.0.1", "192.168.0.0/16"],
    ]
    const outside: Array<[string, string]> = [
        ["172.32.0.1", "172.16.0.0/12"],
        ["8.8.8.8", "10.0.0.0/8"],
        ["100.128.0.1", "100.64.0.0/10"],
        ["11.0.0.1", "10.0.0.0/8"],
        ["192.169.0.1", "192.168.0.0/16"],
    ]

    for (const [ip, cidr] of inside) {
        it(`matches ${ip} to ${cidr}`, () => {
            const result = runEgress(["--cidr-check", ip, cidr], {})
            assert.equal(result.status, 0, result.stderr)
        })
    }

    for (const [ip, cidr] of outside) {
        it(`does not match ${ip} to ${cidr}`, () => {
            const result = runEgress(["--cidr-check", ip, cidr], {})
            assert.equal(result.status, 1)
        })
    }
})

describe("block-private-egress dry-run", () => {
    it("rejects private ranges and allows only companion addresses before those rejects", () => {
        const result = dryRun()
        assert.equal(result.status, 0, result.stderr)
        const out = result.stdout
        const rejects = [
            "-d 0.0.0.0/8 -j REJECT",
            "-d 10.0.0.0/8 -j REJECT",
            "-d 127.0.0.0/8 -j REJECT",
            "-d 169.254.0.0/16 -j REJECT",
            "-d 172.16.0.0/12 -j REJECT",
            "-d 192.168.0.0/16 -j REJECT",
            "-d 100.64.0.0/10 -j REJECT",
            "-d ::1/128 -j REJECT",
            "-d fc00::/7 -j REJECT",
            "-d fe80::/10 -j REJECT",
            "-d ::ffff:0:0/104 -j REJECT",
            "-d ::ffff:a00:0/104 -j REJECT",
            "-d ::ffff:7f00:0/104 -j REJECT",
            "-d ::ffff:a9fe:0/112 -j REJECT",
            "-d ::ffff:ac10:0/108 -j REJECT",
            "-d ::ffff:c0a8:0/112 -j REJECT",
            "-d ::ffff:6440:0/106 -j REJECT",
        ]
        for (const rule of rejects) {
            assert.ok(out.includes(rule), rule)
        }
        const cipher = "-d 172.18.0.5 -p tcp --dport 8001 -j ACCEPT"
        const companion = "-d 172.18.0.6 -p tcp --dport 8282 -j ACCEPT"
        const spotify = "-d 172.18.0.7 -p tcp --dport 8080 -j ACCEPT"
        assert.ok(lineIndex(out, cipher) < lineIndex(out, "-d 172.16.0.0/12 -j REJECT"))
        assert.ok(lineIndex(out, companion) < lineIndex(out, "-d 172.16.0.0/12 -j REJECT"))
        assert.ok(lineIndex(out, spotify) < lineIndex(out, "-d 172.16.0.0/12 -j REJECT"))
        assert.equal(out.includes("-d 172.18.0.5 -j ACCEPT"), false)
        assert.equal(out.includes("-d 172.18.0.6 -j ACCEPT"), false)
        assert.equal(out.includes("-d 172.18.0.7 -j ACCEPT"), false)
        for (const [ip, dport] of [
            ["172.18.0.5", "8001"],
            ["172.18.0.6", "8282"],
            ["172.18.0.7", "8080"],
        ] as const) {
            const accepts = out
                .split("\n")
                .filter((line) => line.includes(`-d ${ip} `) && line.includes("-j ACCEPT"))
            assert.ok(accepts.length > 0, ip)
            assert.ok(
                accepts.every((line) => line.includes(`--dport ${dport}`)),
                `other ports on ${ip} must fall through to the private-range REJECT`
            )
        }
        const loopback = "-m owner --uid-owner llhealth -d 127.0.0.1 -p tcp --dport 2333 -j ACCEPT"
        assert.ok(lineIndex(out, loopback) < lineIndex(out, "-d 127.0.0.0/8 -j REJECT"))
        const unscopedLoopback = out.split("\n").filter((line) => {
            return (
                line.includes("-d 127.0.0.1 ") &&
                line.includes("-j ACCEPT") &&
                !line.includes("--uid-owner llhealth")
            )
        })
        assert.deepEqual(unscopedLoopback, [])
        const stubUdp = "-d 127.0.0.11 -p udp -m conntrack --ctorigdstport 53 -j ACCEPT"
        const stubTcp = "-d 127.0.0.11 -p tcp -m conntrack --ctorigdstport 53 -j ACCEPT"
        assert.ok(lineIndex(out, stubUdp) < lineIndex(out, "-d 127.0.0.0/8 -j REJECT"))
        assert.ok(lineIndex(out, stubTcp) < lineIndex(out, "-d 127.0.0.0/8 -j REJECT"))
        const stubAccepts = out
            .split("\n")
            .filter((line) => line.includes("-d 127.0.0.11 ") && line.includes("-j ACCEPT"))
        assert.deepEqual(stubAccepts, [
            `iptables -A LAVALINK_EGRESS ${stubUdp}`,
            `iptables -A LAVALINK_EGRESS ${stubTcp}`,
        ])
        assert.equal(out.includes("-d 127.0.0.11 -p udp --dport 53"), false)
        assert.equal(out.includes("-d 127.0.0.11 -p tcp --dport 53"), false)
        assert.ok(
            lineIndex(out, "-d ::ffff:ac12:5 -p tcp --dport 8001 -j ACCEPT") <
                lineIndex(out, "-d ::ffff:ac10:0/108 -j REJECT")
        )
        assert.ok(
            out.includes("-m owner --uid-owner llhealth -d ::1 -p tcp --dport 2333 -j ACCEPT")
        )
        assert.equal(out.includes("postgres-db"), false)
        assert.equal(out.includes("-d 10.0.0.5 -j ACCEPT"), false)
        assert.equal(out.includes("-d 127.0.0.1 -j ACCEPT"), false)
        assert.equal(out.includes("-d 169.254.169.254 -j ACCEPT"), false)
    })

    it("keeps a non-stub resolver on port 53 and does not allow the bridge gateway", () => {
        const result = dryRun({
            LAVALINK_EGRESS_STUB_NAMESERVERS: "127.0.0.11,1.1.1.1",
            LAVALINK_EGRESS_STUB_GATEWAYS: "172.18.0.1",
        })
        assert.equal(result.status, 0, result.stderr)
        const out = result.stdout
        const stubUdp = "-d 127.0.0.11 -p udp -m conntrack --ctorigdstport 53 -j ACCEPT"
        const stubTcp = "-d 127.0.0.11 -p tcp -m conntrack --ctorigdstport 53 -j ACCEPT"
        assert.ok(lineIndex(out, stubUdp) < lineIndex(out, "-d 127.0.0.0/8 -j REJECT"))
        assert.ok(lineIndex(out, stubTcp) < lineIndex(out, "-d 127.0.0.0/8 -j REJECT"))
        assert.ok(out.includes("-d 1.1.1.1 -p udp --dport 53 -j ACCEPT"))
        assert.ok(out.includes("-d 1.1.1.1 -p tcp --dport 53 -j ACCEPT"))
        assert.equal(out.includes("-d 1.1.1.1 -j ACCEPT"), false)
        assert.equal(out.includes("172.18.0.1"), false)
    })

    it("allows a resolved RFC1918 companion address and still rejects the rest of that range", () => {
        const result = dryRun({
            LAVALINK_EGRESS_STUB_RESOLVE:
                "yt-cipher=10.0.0.5,invidious-companion=192.168.1.9,spotify-tokener=100.64.1.1",
        })
        assert.equal(result.status, 0, result.stderr)
        const out = result.stdout
        assert.ok(
            lineIndex(out, "-d 10.0.0.5 -p tcp --dport 8001 -j ACCEPT") <
                lineIndex(out, "-d 10.0.0.0/8 -j REJECT")
        )
        assert.ok(
            lineIndex(out, "-d 192.168.1.9 -p tcp --dport 8282 -j ACCEPT") <
                lineIndex(out, "-d 192.168.0.0/16 -j REJECT")
        )
        assert.ok(
            lineIndex(out, "-d 100.64.1.1 -p tcp --dport 8080 -j ACCEPT") <
                lineIndex(out, "-d 100.64.0.0/10 -j REJECT")
        )
        assert.equal(out.includes("-d 10.0.0.5 -j ACCEPT"), false)
    })

    it("allows the host from INVIDIOUS_COMPANION_URL", () => {
        const result = dryRun({
            INVIDIOUS_COMPANION_URL: "http://companion.internal:8282",
            LAVALINK_EGRESS_STUB_RESOLVE:
                "yt-cipher=172.18.0.5,companion.internal=172.18.0.9,spotify-tokener=172.18.0.7",
        })
        assert.equal(result.status, 0, result.stderr)
        assert.ok(result.stdout.includes("-d 172.18.0.9 -p tcp --dport 8282 -j ACCEPT"))
        assert.equal(result.stdout.includes("-d 172.18.0.9 -j ACCEPT"), false)
        assert.equal(result.stdout.includes("invidious-companion"), false)
    })

    it("uses the cipher and companion URL ports and no other port on those addresses", () => {
        const result = dryRun({
            LAVALINK_YOUTUBE_CIPHER_URL: "http://yt-cipher:9001",
            INVIDIOUS_COMPANION_URL: "https://invidious-companion/stream",
            LAVALINK_SPOTIFY_TOKEN_URL: "http://spotify-tokener:8080/api/token",
        })
        assert.equal(result.status, 0, result.stderr)
        const out = result.stdout
        assert.ok(out.includes("-d 172.18.0.5 -p tcp --dport 9001 -j ACCEPT"))
        assert.ok(out.includes("-d 172.18.0.6 -p tcp --dport 443 -j ACCEPT"))
        assert.ok(out.includes("-d 172.18.0.7 -p tcp --dport 8080 -j ACCEPT"))
        assert.equal(out.includes("--dport 8001"), false)
        assert.equal(out.includes("--dport 8282"), false)
        assert.equal(out.includes("-d 172.18.0.5 -j ACCEPT"), false)
    })

    it("refuses a companion address that would open loopback, IMDS, or IPv6 link-local", () => {
        for (const bad of ["127.0.0.1", "169.254.169.254", "fe80::1", "0.1.2.3", "::1"]) {
            const result = dryRun({
                LAVALINK_EGRESS_STUB_RESOLVE: `yt-cipher=${bad},invidious-companion=172.18.0.6,spotify-tokener=172.18.0.7`,
            })
            assert.notEqual(result.status, 0, bad)
            assert.match(result.stderr, /refusing exception/)
            assert.equal(result.stdout.includes("iptables -A OUTPUT"), false, bad)
        }
    })
})

describe("lavalink compose egress", () => {
    const compose = readFileSync(path.join(root, "docker-compose.yml"), "utf8")
    const entrypoint = readFileSync(path.join(root, "Lavalink/entrypoint.sh"), "utf8")
    const dockerfile = readFileSync(path.join(root, "Lavalink/Dockerfile"), "utf8")

    it("puts Lavalink and companions on playback, and Postgres only on internal", () => {
        assert.deepEqual(networksOf(serviceBlock(compose, "lavalink")), ["playback"])
        assert.deepEqual(networksOf(serviceBlock(compose, "yt-cipher")), ["playback"])
        assert.deepEqual(networksOf(serviceBlock(compose, "invidious-companion")), ["playback"])
        assert.deepEqual(networksOf(serviceBlock(compose, "spotify-tokener")), ["playback"])
        assert.deepEqual(networksOf(serviceBlock(compose, "postgres-db")), ["internal"])
        assert.deepEqual(networksOf(serviceBlock(compose, "dimbybot")), ["internal", "playback"])
        const lavalink = serviceBlock(compose, "lavalink")
        assert.match(lavalink, /cap_add:\n {12}- NET_ADMIN/)
        assert.equal(lavalink.includes("privileged:"), false)
        assert.equal(serviceBlock(compose, "postgres-db").includes("NET_ADMIN"), false)
    })

    it("installs the filter before Java and fails closed", () => {
        const filterAt = entrypoint.indexOf("/bin/sh /app/block-private-egress.sh || exit 1")
        const javaAt = entrypoint.indexOf("exec java -jar Lavalink.jar")
        assert.ok(filterAt >= 0)
        assert.ok(javaAt > filterAt)
        assert.match(dockerfile, /iptables/)
        assert.match(dockerfile, /COPY block-private-egress\.sh/)
        assert.match(
            entrypoint,
            /LAVALINK_SPOTIFY_TOKEN_URL=\$\{LAVALINK_SPOTIFY_TOKEN_URL:-http:\/\/spotify-tokener:8080\/api\/token\}/
        )
        assert.match(entrypoint, /customTokenEndpoint: "\$\{LAVALINK_SPOTIFY_TOKEN_URL\}"/)
        const healthcheck = readFileSync(path.join(root, "Lavalink/healthcheck.sh"), "utf8")
        assert.match(healthcheck, /su -m -s \/bin\/sh llhealth/)
        assert.match(dockerfile, /adduser .* llhealth/)
    })
})
