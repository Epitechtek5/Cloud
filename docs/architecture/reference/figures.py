"""Reference architecture of the pixel canvas on Google Cloud: four figures, drawn by hand.

Writes one SVG per figure next to this script. The official Google Cloud icons of ../icons are embedded as data URIs
and the text uses system fonts only, so the files render the same on GitHub, offline and in CI. Python 3 only, no
dependency:

    python3 docs/architecture/reference/figures.py

Maintained by hand from the Terraform of infra/ on dev (see docs/architecture.md, "Updating the diagram").
Coordinates are SVG units; after a change, open the four SVGs and check that no label crosses an arrow or a box.
"""
import base64
import html
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
ICONS_DIR = HERE.parent / "icons"

ICONS = {
    "run": "ServerlessComputing-512-color.svg",
    "pubsub": "DataAnalytics-512-color.svg",
    "gcs": "Cloud_Storage-512-color.svg",
    "db": "Databases-512-color.svg",
    "net": "Networking-512-color-rgb.svg",
    "api": "IntegrationServices-512-color.svg",
    "iam": "SecurityIdentity-512-color.svg",
    "obs": "Observability-512-color.svg",
    "gke": "GKE-512-color.svg",
}

SANS = '"Segoe UI", Roboto, "Helvetica Neue", Arial, "Liberation Sans", sans-serif'
MONO = 'Consolas, "Roboto Mono", Menlo, "DejaVu Sans Mono", "Liberation Mono", monospace'

# Light theme only: GitHub shows an SVG as an image, on a white card here (see the background rect).
CSS = f"""
text{{fill:#1f1f1f;font-family:{SANS}}}
.zone-pub{{fill:#fef7e0;stroke:#f4d57a}}
.zone-priv{{fill:#eef3fd;stroke:#c3d5f7}}
.zl{{font-size:13px;font-weight:700}}
.zs{{font-size:11.5px;fill:#5f6368}}
.grp{{fill:none;stroke:#3c4043;stroke-opacity:.35;stroke-width:1.2}}
.grp.in{{stroke-dasharray:5 4}}
.gt{{font-size:12.5px;font-weight:700}}
.card rect{{fill:#ffffff;stroke:#dadce0;stroke-width:1.3}}
.ext rect{{fill:#ffffff;stroke:#3c4043;stroke-width:1.3}}
.topic rect{{fill:#e8f0fe;stroke:#1a73e8;stroke-width:1.3}}
.p{{font-size:10.5px;fill:#5f6368;font-weight:500}}
.n{{font-family:{MONO};font-size:11.5px;font-weight:600}}
.nt{{font-size:13px;font-weight:700}}
.s{{font-size:11px;fill:#5f6368}}
.lg{{font-size:11.5px;fill:#5f6368}}
.e{{fill:none;stroke:#3c4043;stroke-width:1.5}}
.e.evt{{stroke:#1a73e8}}
.e.rt{{stroke:#d93025;stroke-width:1.8}}
.ah.req{{fill:#3c4043}}
.ah.evt{{fill:#1a73e8}}
.ah.rt{{fill:#d93025}}
.lb{{font-family:{MONO};font-size:10.5px;font-weight:500;paint-order:stroke;stroke:#ffffff;stroke-width:4px;stroke-linejoin:round}}
.lb.pz{{stroke:#fef7e0}}
.lb.vz{{stroke:#eef3fd}}
.lb.evt{{fill:#1a73e8}}
.lb.rt{{fill:#d93025}}
.lb.b{{font-weight:700}}
"""


def esc(s):
    return html.escape(s, quote=False)


def t(x, y, s, cls="s", anchor=None):
    a = f' text-anchor="{anchor}"' if anchor else ""
    return f'<text class="{cls}" x="{x}" y="{y}"{a}>{esc(s)}</text>'


def box(x, y, w, h, icon=None, prod=None, name=None, lines=(), cls="card", mono=True):
    """A resource: icon and product on the first line, its name, then up to three detail lines."""
    p = [f'<g class="{cls}"><rect x="{x}" y="{y}" width="{w}" height="{h}" rx="8"/>']
    if icon:
        p.append(f'<use href="#i-{icon}" x="{x + 8}" y="{y + 6}" width="17" height="17"/>')
    if prod:
        p.append(t(x + (31 if icon else 10), y + 19, prod, "p"))
    if name:
        p.append(t(x + 10, y + 38, name, "n" if mono else "nt"))
    for i, line in enumerate(lines):
        p.append(t(x + 10, y + 54 + 14 * i, line, "s"))
    p.append("</g>")
    return "".join(p)


def arrow(d, kind="req"):
    """kind: req = HTTPS or gRPC call, evt = Pub/Sub event, rt = real time back to the browser (dashed)."""
    dash = ' stroke-dasharray="6 4"' if kind == "rt" else ""
    return f'<path class="e {kind}" d="{d}"{dash} marker-end="url(#ah-{kind})"/>'


def zoned(body, split):
    """Gives each arrow label the halo of the zone it sits on: public above y=split, private below."""
    def fix(m):
        zone = "pz" if float(m.group(3)) < split else "vz"
        return f'<text class="lb{m.group(1)} {zone}" x="{m.group(2)}" y="{m.group(3)}"'
    return [re.sub(r'<text class="lb([^"]*)" x="([^"]+)" y="([^"]+)"', fix, b) for b in body]


def legend(y):
    """The conventions of every figure, on one line."""
    items = [
        '<rect class="zone-pub" x="24" y="{0}" width="18" height="12" rx="3"/>', t(50, y + 10, "Public zone", "lg"),
        '<rect class="zone-priv" x="140" y="{0}" width="18" height="12" rx="3"/>', t(166, y + 10, "Private zone (IAM)", "lg"),
        '<g class="topic"><rect x="296" y="{0}" width="18" height="12" rx="3"/></g>', t(322, y + 10, "Pub/Sub topic", "lg"),
        f'<path class="e req" d="M424,{y + 6} H456"/>', t(464, y + 10, "HTTPS or gRPC call (protocol on the arrow)", "lg"),
        f'<path class="e evt" d="M712,{y + 6} H744"/>', t(752, y + 10, "Pub/Sub event", "lg"),
        f'<path class="e rt" d="M856,{y + 6} H888" stroke-dasharray="6 4"/>', t(896, y + 10, "Real time to the browser", "lg"),
        f'<use href="#i-run" x="1062" y="{y - 2}" width="16" height="16"/>', t(1084, y + 10, "Official Google Cloud icons", "lg"),
    ]
    return [i.replace("{0}", str(y)) for i in items]


def svg(w, h, title, body):
    used = sorted(set(re.findall(r'href="#i-([a-z]+)"', "".join(body))))
    symbols = "".join(
        f'<symbol id="i-{k}" viewBox="0 0 512 512"><image href="data:image/svg+xml;base64,'
        f'{base64.b64encode((ICONS_DIR / ICONS[k]).read_bytes()).decode()}" width="512" height="512"/></symbol>'
        for k in used
    )
    markers = "".join(
        f'<marker id="ah-{k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" '
        f'orient="auto-start-reverse"><path class="ah {k}" d="M0,0 L10,5 L0,10 z"/></marker>'
        for k in ("req", "evt", "rt")
    )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img">\n'
        f"<title>{esc(title)}</title>\n<style>{CSS}</style>\n<defs>{markers}{symbols}</defs>\n"
        f'<rect x="0.5" y="0.5" width="{w - 1}" height="{h - 1}" rx="12" fill="#ffffff" stroke="#dadce0"/>\n'
        + "\n".join(body) + "\n</svg>\n"
    )


# ---------------------------------------------------------------- figure 1: request path
C = {1: 270, 2: 440, 3: 610, 4: 780, 5: 950}  # left edge of each pipeline column, boxes 140 wide
MID = {k: v + 70 for k, v in C.items()}

f1 = [
    '<rect class="zone-pub" x="8" y="8" width="1284" height="232" rx="14"/>',
    t(24, 30, "Public · Internet", "zl"),
    '<rect class="zone-priv" x="8" y="252" width="1284" height="730" rx="14"/>',
    t(1124, 276, "Private · Google Cloud", "zl"),
    t(1124, 292, "project, no public IP:", "zs"),
    t(1124, 306, "every call goes through IAM", "zs"),
    # clients
    box(30, 40, 260, 68, prod="Client", name="Browser / Discord Activity", lines=["Vite + TypeScript front, one canvas per tile"], cls="ext", mono=False),
    box(910, 40, 378, 68, prod="Third party", name="Discord", lines=["slash commands · API v10 (OAuth2, webhooks)"], cls="ext", mono=False),
    # public entry points
    box(30, 148, 202, 76, icon="net", prod="Cloud Load Balancing + CDN", name="Global HTTPS LB", lines=["<ip>.sslip.io, managed certificate", "TLS 1.2+, :80 → 301 HTTPS"], mono=False),
    box(270, 148, 650, 76, icon="api", prod="API Gateway", name="pixel-canvas · *.gateway.dev (europe-west1)",
        lines=["checks the session JWT (iss, aud, exp) on /pixels; /discord and /auth go through without a JWT",
               "then calls the function with a Google ID token signed for SA api-gateway"]),
    arrow("M80,108 V146"), t(88, 131, "HTTPS · app, /tiles/*", "lb"),
    arrow("M282,108 V146"), t(290, 131, "HTTPS · Bearer JWT", "lb"),
    arrow("M910,74 H870 V146"), t(862, 131, "HTTPS POST · Ed25519 signature", "lb", "end"),
    # frontend bucket
    box(70, 326, 162, 78, icon="gcs", prod="Cloud Storage", name="frontend bucket", lines=["private, read by the", "load balancer agent"]),
    arrow("M140,224 V324"), t(147, 300, "backend bucket", "lb"),
    # proxies
    '<rect class="grp" x="258" y="308" width="842" height="108" rx="12"/>',
    box(C[1], 326, 140, 78, icon="run", prod="Cloud Run function", name="discord-proxy", lines=["verifies Ed25519", "PING, deferred ack"]),
    box(C[2], 326, 140, 78, icon="run", prod="Cloud Run function", name="draw-proxy", lines=["POST /pixels", "validates, answers 202"]),
    box(C[3], 326, 140, 78, icon="run", prod="Cloud Run function", name="pixel-reader", lines=["GET /pixels/{x}/{y}", "reads Firestore"]),
    box(C[4], 326, 140, 78, icon="run", prod="Cloud Run function", name="auth-discord", lines=["POST /auth/discord", "OAuth2 code → JWT"]),
    t(958, 342, "Proxies", "gt"),
    t(958, 358, "ingress all, but", "s"),
    t(958, 372, "run.invoker only for", "s"),
    t(958, 386, "SA api-gateway:", "s"),
    t(958, 400, "direct call → 403", "s"),
] + [arrow(f"M{MID[k]},224 V324") for k in (1, 2, 3, 4)] + [
    arrow("M920,350 H935 V110"), t(943, 268, "HTTPS · OAuth2", "lb"), t(943, 282, "code exchange", "lb"),
    # proxies -> topics
    arrow(f"M{MID[1]},404 V484", "evt"), arrow(f"M{MID[2]},404 V484", "evt"),
    t(518, 450, "gRPC publish + correlation_id", "lb evt"),
    # pub/sub
    '<rect class="grp" x="258" y="470" width="842" height="108" rx="12"/>',
    box(C[1], 486, 140, 78, icon="pubsub", prod="Pub/Sub topic", name="discord.command", lines=["ack 60 s · + .dlq"], cls="topic"),
    box(C[2], 486, 140, 78, icon="pubsub", prod="Pub/Sub topic", name="pixel.draw", lines=["ack 30 s · + .dlq"], cls="topic"),
    box(C[3], 486, 140, 78, icon="pubsub", prod="Pub/Sub topic", name="pixel.processed", lines=["ack 30 s · + .dlq"], cls="topic"),
    box(C[4], 486, 140, 78, icon="pubsub", prod="Pub/Sub topic", name="snapshot.requested", lines=["ack 300 s · + .dlq", "from command-worker"], cls="topic"),
    box(C[5], 486, 140, 78, icon="pubsub", prod="Pub/Sub topic", name="snapshot.ready", lines=["ack 60 s · + .dlq"], cls="topic"),
    '<use href="#i-pubsub" x="58" y="486" width="17" height="17"/>',
    t(80, 500, "Pub/Sub", "gt"),
    t(58, 518, "HTTPS push subscriptions,", "s"),
    t(58, 532, "OIDC token of the push SA,", "s"),
    t(58, 546, "5 attempts, backoff", "s"),
    t(58, 560, "10 s → 600 s, then", "s"),
    t(58, 574, "<topic>.dlq (14 days)", "s"),
    # push to workers
] + [arrow(f"M{MID[k]},564 V634", "evt") for k in (1, 2, 3, 4, 5)] + [
    t(690, 602, "HTTPS push + OIDC", "lb evt"),
    arrow("M400,636 V598 H480 V566", "evt"), t(406, 592, "publishes", "lb evt"),
    arrow("M570,636 V598 H650 V566", "evt"), t(576, 592, "publishes", "lb evt"),
    # workers
    '<rect class="grp" x="258" y="620" width="842" height="108" rx="12"/>',
    box(C[1], 636, 140, 78, icon="run", prod="Cloud Run function", name="command-worker", lines=["dispatch, admin", "Discord answer"]),
    box(C[2], 636, 140, 78, icon="run", prod="Cloud Run function", name="draw-worker", lines=["pause, per-user quota", "idempotent pixels"]),
    box(C[3], 636, 140, 78, icon="run", prod="Cloud Run function", name="tile-renderer", lines=["256² PNG per tile", "reads the pixels"]),
    box(C[4], 636, 140, 78, icon="run", prod="Cloud Run function", name="snapshot-worker", lines=["reads the grid", "renders a dated PNG"]),
    box(C[5], 636, 140, 78, icon="run", prod="Cloud Run function", name="snapshot-notifier", lines=["V4 signed URL (1 h)", "posted on Discord"]),
    t(58, 652, "Workers", "gt"),
    t(58, 668, "internal ingress, only", "s"),
    t(58, 682, "the push SA invokes,", "s"),
    t(58, 696, "2xx = ack, otherwise", "s"),
    t(58, 710, "redelivery", "s"),
    arrow("M1090,690 H1110 V110"), t(1118, 132, "HTTPS · interaction", "lb"), t(1118, 146, "webhook", "lb"),
    # data
    box(270, 790, 330, 82, icon="db", prod="Firestore (native mode)", name="pixels · session · users · userEvents",
        lines=["processedBatches · processedCommands · tileState", "the browser reads, never writes (rules)"]),
    box(610, 790, 140, 82, icon="gcs", prod="Cloud Storage", name="tiles bucket", lines=["256² PNG, private", "served by the CDN"]),
    box(780, 790, 140, 82, icon="gcs", prod="Cloud Storage", name="snapshots bucket", lines=["private, versioned", "read by signed URL"]),
    arrow(f"M{MID[1]},714 V788"), t(348, 756, "reads, writes", "lb"),
    arrow(f"M{MID[2]},714 V788"), t(518, 756, "transaction", "lb"),
    arrow(f"M{MID[3]},714 V788"), t(688, 756, "writes PNG", "lb"),
    arrow(f"M{MID[4]},714 V788"), t(858, 756, "writes PNG", "lb"),
    arrow("M920,830 H935 V525 H948", "evt"), t(943, 760, "GCS notification", "lb evt"), t(943, 774, "OBJECT_FINALIZE", "lb evt"),
    t(943, 788, "(no Eventarc trigger)", "lb evt"),
    # real time back to the browser
    arrow("M270,830 H250 V110", "rt"),
    t(240, 764, "real time", "lb rt b", "end"),
    t(240, 778, "onSnapshot, HTTPS", "lb rt", "end"),
    t(240, 792, "read only", "lb rt", "end"),
    t(240, 806, "(Firebase token)", "lb rt", "end"),
    # tiles through the CDN
    arrow("M44,224 V934 H680 V874"),
    t(60, 926, "HTTPS GET /tiles/{tx}/{ty}.png: tiles bucket through Cloud CDN (Cache-Control 10 s)", "lb"),
    # platform services
    box(1124, 326, 164, 92, icon="iam", prod="Secret Manager", cls="card"),
    t(1134, 370, "Discord secrets (env", "s"), t(1134, 384, "variables) and alert", "s"),
    t(1134, 398, "webhook, each read by", "s"), t(1134, 412, "its function's own SA", "s"),
    box(1124, 486, 164, 92, icon="iam", prod="IAM Credentials API", cls="card"),
    t(1134, 530, "signJwt: session JWT", "s"), t(1134, 544, "(auth-discord)", "s"),
    t(1134, 558, "signBlob: V4 signed", "s"), t(1134, 572, "URL (snapshot-notifier)", "s"),
    box(1124, 636, 164, 92, icon="iam", prod="Firebase Auth", cls="card"),
    t(1134, 680, "custom token minted by", "s"), t(1134, 694, "auth-discord: opens", "s"),
    t(1134, 708, "Firestore reads to the", "s"), t(1134, 722, "browser", "s"),
    box(1124, 790, 164, 148, icon="iam", prod="IAM boundaries", cls="card"),
    t(1134, 834, "one service account per", "s"), t(1134, 848, "function (fn-<name>) and", "s"),
    t(1134, 862, "per push subscription", "s"), t(1134, 876, "(push-<worker>); roles on", "s"),
    t(1134, 890, "the resource: topic, secret,", "s"), t(1134, 904, "bucket, function. Firestore", "s"),
    t(1134, 918, "only: project role (no", "s"), t(1134, 932, "per-collection IAM)", "s"),
] + legend(1000)
FIG1 = svg(1300, 1030,
           "Request path: Discord and the browser only enter through the load balancer and API Gateway; the proxies "
           "publish to Pub/Sub, which pushes to private workers that write to Firestore and Cloud Storage; the browser "
           "gets the pixels in real time from Firestore.", zoned(f1, 246))

# ---------------------------------------------------------------- figure 2: retries
f2 = [
    box(20, 110, 180, 70, prod="Proxy or worker", name="publish", lines=["correlation_id attribute"], cls="ext", mono=False),
    box(260, 110, 210, 70, icon="pubsub", prod="Pub/Sub", name="<topic>.sub (push)", lines=["ack 30 to 300 s"], cls="topic"),
    box(540, 110, 190, 70, icon="run", prod="Cloud Run function", name="worker", lines=["answers 204, 400 or 500"]),
    box(820, 30, 220, 60, prod="Success", name="ack, message removed", cls="card", mono=False),
    box(820, 200, 180, 64, icon="pubsub", prod="Pub/Sub", name="<topic>.dlq", lines=["after 5 attempts"], cls="topic"),
    box(1035, 200, 135, 64, prod="Pull · 14 days", name=".dlq.sub", lines=["inspect, replay"], cls="topic"),
    arrow("M200,145 H258", "evt"), t(229, 138, "gRPC", "lb evt", "middle"),
    arrow("M470,145 H538", "evt"), t(505, 138, "HTTPS push", "lb evt", "middle"), t(505, 164, "+ OIDC", "lb evt", "middle"),
    arrow("M730,130 H780 V60 H818", "evt"), t(788, 104, "2xx (204)", "lb evt"),
    arrow("M730,160 H780 V232 H818", "evt"), t(774, 214, "5th failure", "lb evt", "end"),
    arrow("M1000,232 H1033", "evt"),
    arrow("M635,180 V262 H365 V182", "evt"),
    t(378, 284, "400, 500 or ack deadline exceeded → redelivery after 10 s → 600 s (exponential backoff)", "lb evt"),
]
FIG2 = svg(1180, 300,
           "Pub/Sub retry cycle: a worker that answers 2xx acknowledges the message; otherwise Pub/Sub redelivers with "
           "a backoff of 10 to 600 seconds, and after 5 failures the message goes to the dead-letter topic of the "
           "channel.", f2)

# ---------------------------------------------------------------- figure 3: CI/CD and foundation
f3 = [
    '<rect class="zone-pub" x="8" y="8" width="1284" height="212" rx="14"/>',
    t(24, 30, "Public · Internet", "zl"),
    '<rect class="zone-priv" x="8" y="232" width="1284" height="420" rx="14"/>',
    t(24, 254, "Private · prd project", "zl"),
    t(24, 270, "the cluster exists in prd only; dev has the same IAM, without a cluster", "zs"),
    box(30, 44, 380, 96, prod="GitHub", name="Epitechtek5/Cloud · Actions",
        lines=["rulesets on main, dev and tags · signed commits", "environments dev and prd (reviewers on prd)",
               "variables CI_RUNNER and CI_RUNNER_TRUSTED"], cls="ext"),
    box(460, 44, 300, 96, prod="GitHub-hosted runners", name="ubuntu-latest",
        lines=["deploy-env and destroy only:", "they create or destroy the", "cluster of the runners itself"], cls="ext"),
    box(810, 44, 470, 96, icon="iam", prod="Google APIs (public)", name="sts.googleapis.com · iamcredentials",
        lines=["exchanges the GitHub OIDC token for a short-lived token (1 h)", "of gha-deploy (apply) or gha-plan (read only)"]),
    arrow("M410,92 H458"), t(434, 84, "jobs", "lb", "middle"),
    arrow("M760,92 H808"), t(784, 84, "OIDC", "lb", "middle"),
    arrow("M1065,140 V282"), t(1073, 196, "short-lived token 1 h", "lb"),
    # VPC and cluster
    '<rect class="grp" x="24" y="284" width="800" height="356" rx="12"/>',
    '<use href="#i-net" x="36" y="290" width="17" height="17"/>',
    t(58, 303, "VPC huiledecloud-prd-vpc · 10.1.0.0/16 · firewall: all ingress denied", "gt"),
    '<rect class="grp in" x="40" y="316" width="560" height="310" rx="10"/>',
    '<use href="#i-gke" x="52" y="322" width="17" height="17"/>',
    t(74, 336, "Private zonal GKE · huiledecloud-prd-runners · europe-west9-b · DNS endpoint (IAM)", "gt"),
    box(56, 352, 240, 78, prod="Helm through Terraform", name="ARC controller", lines=["+ 1 listener per scale set", "namespace arc-systems"]),
    box(340, 352, 244, 78, prod="Helm through Terraform", name="2 runner scale sets", lines=["PR: 4 max · trusted: 2 max", "1 ephemeral pod per job"]),
    arrow("M296,391 H338"), t(317, 384, "pods", "lb", "middle"),
    box(56, 468, 240, 78, icon="gke", prod="Node pool", name="runners", lines=["e2-standard-4 Spot, 50 GB", "autoscaling 1 → 3 nodes"]),
    box(340, 468, 244, 78, icon="gke", prod="Node pool", name="runners-trusted", lines=["taint ci-runners=trusted", "autoscaling 0 → 1 node"]),
    arrow("M390,430 V446 H176 V466"), t(184, 461, "PR jobs", "lb"),
    arrow("M520,430 V466"), t(528, 452, "trusted jobs", "lb"),
    box(56, 562, 528, 52, icon="iam", prod="External Secrets Operator (Helm)",
        name="GitHub App key: Secret Manager → Kubernetes secret", cls="card"),
    box(630, 352, 180, 78, icon="net", prod="Cloud NAT + Router", name="egress only", lines=["auto-allocated IP,", "no ingress"], mono=False),
    arrow("M584,391 H628"),
    arrow("M720,352 V178 H220 V142"),
    t(232, 170, "outbound HTTPS · the self-hosted runners long-poll GitHub for jobs", "lb"),
    # identity, state, stacks
    box(850, 284, 430, 78, icon="iam", prod="Workload Identity Federation", name="pool github → gha-deploy, gha-plan",
        lines=["condition: repository, owner (ids) and environment"]),
    box(850, 392, 200, 70, icon="gcs", prod="Cloud Storage", name="huiledecloud-prd-tfstate", lines=["1 prefix per stack, versioned"]),
    arrow("M950,362 V390"), t(958, 380, "gcs backend", "lb"),
    '<rect class="grp" x="850" y="486" width="430" height="142" rx="12"/>',
    t(862, 504, "Terraform stacks", "gt"),
    box(860, 516, 100, 96, name="access", lines=["WIF, accounts,", "humans", "by hand"]),
    box(965, 516, 100, 96, name="billing", lines=["budgets,", "cost alerts", "by hand"]),
    box(1070, 516, 100, 96, name="foundation", lines=["VPC, NAT,", "GKE, ARC", "pipeline"]),
    box(1175, 516, 100, 96, name="serverless", lines=["all of", "figure 1", "pipeline"]),
    arrow("M1180,362 V484"), t(1188, 430, "plan / apply", "lb"),
] + legend(668)
FIG3 = svg(1300, 698,
           "CI/CD and foundation: the self-hosted runners run in a private GKE cluster in prd and fetch their jobs from "
           "GitHub outbound through Cloud NAT; every job gets a short-lived Google token through Workload Identity "
           "Federation, without any key.", zoned(f3, 226))

# ---------------------------------------------------------------- figure 4: observability
f4 = [
    box(30, 30, 270, 80, icon="run", prod="Cloud Run functions", name="proxies and workers",
        lines=["JSON logs + correlation_id", "OpenTelemetry spans (W3C)"], mono=False),
    box(30, 140, 270, 66, icon="pubsub", prod="Managed services", name="Pub/Sub, Firestore, Cloud Run", lines=["native metrics"], mono=False),
    box(30, 236, 270, 80, icon="gke", prod="GKE + ARC", name="runners cluster",
        lines=["Managed Service for Prometheus", "(PodMonitoring of the ARC metrics)"], mono=False),
    box(420, 30, 280, 70, icon="obs", prod="Cloud Logging", name="structured logs", lines=["log-based metrics"], mono=False),
    box(420, 130, 280, 70, icon="obs", prod="Cloud Trace", name="end-to-end traces", lines=["traceparent in the Pub/Sub attributes"], mono=False),
    box(420, 230, 280, 70, icon="obs", prod="Cloud Monitoring", name="time series", lines=["native, Prometheus, log-based"], mono=False),
    arrow("M300,60 H418"), t(306, 54, "stdout", "lb"),
    arrow("M300,92 H396 V165 H418"), t(306, 86, "OTel SDK", "lb"),
    arrow("M300,173 H370 V255 H418"), t(306, 167, "metrics", "lb"),
    arrow("M300,276 H418"), t(306, 270, "Prometheus", "lb"),
    box(820, 20, 450, 90, icon="obs", prod="Cloud Monitoring", name="2 dashboards (Terraform)",
        lines=["pixel canvas: functions, queues, DLQ, Firestore", "CI runners: nodes, pods, autoscaler"], mono=False),
    box(820, 140, 450, 70, icon="obs", prod="Alerting", name="8 alert policies in prd",
        lines=["5 on the application, 3 on the cluster · also by e-mail"], mono=False),
    arrow("M700,265 H780 V66 H818"),
    arrow("M780,175 H818"),
    t(772, 124, "dashboards", "lb", "end"),
    t(772, 222, "conditions", "lb", "end"),
    box(820, 250, 140, 66, icon="pubsub", prod="Pub/Sub topic", name="monitoring.alert", lines=["notification channel"], cls="topic"),
    box(990, 250, 140, 66, icon="run", prod="Cloud Run function", name="alert-notifier", lines=["Discord webhook"]),
    box(1160, 250, 110, 66, prod="Third party", name="Discord", lines=["alerts channel"], cls="ext", mono=False),
    arrow("M890,210 V248", "evt"), t(898, 236, "Pub/Sub notification channel", "lb evt"),
    arrow("M960,283 H988", "evt"),
    arrow("M1130,283 H1158"),
]
FIG4 = svg(1300, 330,
           "Observability: logs, traces and metrics of the functions, the managed services and the cluster go to Cloud "
           "Logging, Cloud Trace and Cloud Monitoring; two dashboards and eight alert policies, sent to Discord through "
           "Pub/Sub and alert-notifier.", f4)

FIGURES = {
    "1-request-path.svg": FIG1,
    "2-retries.svg": FIG2,
    "3-cicd-foundation.svg": FIG3,
    "4-observability.svg": FIG4,
}

if __name__ == "__main__":
    for name, content in FIGURES.items():
        (HERE / name).write_text(content, encoding="utf-8", newline="\n")
        print(f"wrote {name} ({len(content) // 1024} KB)")
