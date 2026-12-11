# Task Tracker on Azure: a three-tier lab

Task Tracker is a small to-do app: add a task, tick it off, delete it. The app is deliberately simple. The point of this repository is **what happens around the app**: taking ordinary code that runs on a laptop and running it on Microsoft Azure across four virtual machines, in a network where each tier can only reach what it needs.

The app is built from three tiers:

| Tier | Technology | Runs on |
|---|---|---|
| Presentation | React 19 (Vite build), served by Nginx | `vm-web` |
| Application | Node.js 24, Express 5 REST API | `vm-api` |
| Data | MariaDB | `vm-db` |

A fourth VM, `vm-dev`, is the only machine reachable over SSH from the internet. It is the jumpbox into the network and the machine where the code is built.

Everything in Azure is created by hand, through the portal and the Azure CLI. There is no Terraform, Bicep, Docker or CI pipeline yet. That is a choice, explained in [section 2](#2-why-it-is-built-this-way).

---

## Contents

1. [What this project practises](#1-what-this-project-practises)
2. [Why it is built this way](#2-why-it-is-built-this-way)
3. [The application](#3-the-application)
4. [Architecture](#4-architecture)
5. [Repository layout](#5-repository-layout)
6. [Run it locally](#6-run-it-locally)
7. [Network design](#7-network-design)
8. [Build the Azure environment](#8-build-the-azure-environment)
9. [Configure the VMs](#9-configure-the-vms)
10. [Deploy the application](#10-deploy-the-application)
11. [Remove the NAT gateway](#11-remove-the-nat-gateway)
12. [Verify](#12-verify)
13. [Day-to-day operations](#13-day-to-day-operations)
14. [Problems met and how they were solved](#14-problems-met-and-how-they-were-solved)
15. [Cost and teardown](#15-cost-and-teardown)
16. [What comes next](#16-what-comes-next)

---

## 1. What this project practises

This is a hands-on lab for Azure infrastructure and Linux operations. Each part of the build exercises a specific skill.

| Area | What is practised | Where |
|---|---|---|
| Azure networking | Designing a VNet address space, splitting it into a public and a private subnet, and placing each VM in the right one | [7](#7-network-design), [8.4](#84-vnet-and-subnets) |
| Network security | Writing NSG rules with priorities, overriding Azure's default "allow everything inside the VNet" rule, and allowing only the exact flows the app needs (web → API on 3000, API → DB on 3306, jumpbox → everything on 22) | [7.2](#72-nsg-rules) |
| Outbound internet | Private subnets with no default outbound access; a NAT gateway attached only while packages are installed, then removed | [8.3](#83-nat-gateway-temporary), [11](#11-remove-the-nat-gateway) |
| Secure admin access | SSH keys only, a single jumpbox (`vm-dev`), `ProxyJump` from the laptop, no public IP on the private VMs | [8.6](#86-ssh-access) |
| Linux service management | Running the API as a `systemd` service under a dedicated no-login user, with secrets in a root-owned environment file, logs in `journald` | [9.3](#93-vm-api), [10.3](#103-ship-the-backend) |
| Reverse proxy | Nginx serving the React build and forwarding `/api` to a private backend, so browser and API share one origin (no CORS, no public API) | [9.4](#94-vm-web), [10.4](#104-ship-the-frontend) |
| Database operations | Running MariaDB on its own VM, binding it to a private IP, and giving the app a least-privilege user that may connect only from the API VM | [9.2](#92-vm-db), [10.1](#101-database-schema-and-app-user) |
| Deployment without internet | Building on `vm-dev` and copying artifacts with `rsync`, because the private VMs have no route to npm after setup | [10](#10-deploy-the-application) |
| Deployment-ready code | Configuration from environment variables, a health endpoint, graceful shutdown on `SIGTERM`, logs to stdout, no hard-coded hosts in the frontend | [3.3](#33-what-makes-the-code-deployable) |
| Cost control | Working inside the free-account quota, auto-shutdown, deallocating VMs, deleting the NAT gateway, budget alerts | [15](#15-cost-and-teardown) |
| Troubleshooting | Quota errors, unavailable VM sizes, wrong images, failed resizes, SSH and proxy errors: all met for real during this build | [14](#14-problems-met-and-how-they-were-solved) |

By the end, you should be able to explain, for every packet the app sends, which rule allows it and why nothing else is allowed.

---

## 2. Why it is built this way

| Decision | Choice | Reason |
|---|---|---|
| How Azure is built | Portal + Azure CLI, by hand | Learn each resource and its dependencies before automating them. The CLI commands here are the starting point for a later Bicep/Terraform lab |
| One tier per VM | `vm-web`, `vm-api`, `vm-db` | Each tier gets its own NSG rules, so isolation between tiers is visible and testable |
| A separate jumpbox and build VM | `vm-dev` | One SSH entry point to audit and lock down. Building on Linux x64 matches the target VMs exactly |
| No Docker | Nginx + `systemd` directly on Ubuntu | On 1 GB VMs a container runtime costs memory for no gain, the private VMs cannot pull images without internet, and this lab is about the Linux and network basics that containers later hide |
| Frontend → API | Relative `/api` URLs through Nginx | One origin: no CORS, and the API never needs a public IP |
| Private VMs' internet access | NAT gateway, attached only during setup | Private subnets have no default outbound access. The NAT gateway is billed hourly, so it is removed once packages are installed |
| Secrets | `/etc/taskapp/backend.env` on `vm-api`, never in Git | Code and configuration are separate; the same build runs anywhere |

---

## 3. The application

### 3.1 Features

- List tasks, newest first
- Add a task (title required, up to 255 characters)
- Click a task to toggle done / not done
- Delete a task
- A status line showing whether the API and database are reachable, and which server answered

### 3.2 API

All routes are under `/api`.

| Method | Path | Success | Errors |
|---|---|---|---|
| `GET` | `/api/health` | `200 {"status":"ok","db":"connected","server":"<hostname>"}` | `503 {"status":"error","db":"<reason>","server":"<hostname>"}` |
| `GET` | `/api/tasks` | `200 [ {id, title, done, created_at}, ... ]` | `500` |
| `POST` | `/api/tasks` | `201 {id, title, done:false}` | `400` title missing, too long, or invalid JSON |
| `PATCH` | `/api/tasks/:id` | `200 {"ok":true}` (toggles `done`) | `404` no such task |
| `DELETE` | `/api/tasks/:id` | `200 {"ok":true}` | `404` no such task |

Any other `/api` path returns `404 {"error":"not found"}`. Unexpected errors return `500 {"error":"internal error"}`; the details go to the log, not to the client.

### 3.3 What makes the code deployable

These properties are what let the same code run on a laptop and on the VMs without changes.

| Property | Where | Why it matters on Azure |
|---|---|---|
| All configuration from environment variables (`PORT`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `NODE_ENV`) | `backend/server.js` | `systemd` loads them from `/etc/taskapp/backend.env`. `dotenv` reads `backend/.env` locally but never overrides variables already set |
| Listens on `0.0.0.0` | `backend/server.js` | Nginx on `vm-web` connects over the network. Listening on `localhost` only would refuse it (502) |
| `GET /api/health` runs `SELECT 1` and returns 503 on failure | `backend/server.js` | One URL tells you whether the whole chain works. Later used by load-balancer probes |
| 5 s database connect timeout | `backend/server.js` | A blocked port 3306 fails fast with a clear error instead of hanging the request |
| Final error handler + `unhandledRejection` logger | `backend/server.js` | A database outage returns 500/503; the process does not crash |
| Graceful shutdown on `SIGTERM`/`SIGINT` | `backend/server.js` | `systemctl restart` lets in-flight requests finish and closes the DB pool cleanly |
| Logs to stdout/stderr only | `backend/server.js` | `journald` collects them; no log files to rotate |
| `trust proxy` | `backend/server.js` | Client IPs come from Nginx's `X-Forwarded-For` header |
| Pure-JavaScript dependencies (`express`, `mysql2`, `dotenv`) | `backend/package-lock.json` | `node_modules` can be copied between machines safely |
| Relative `/api/...` URLs | `frontend/src/App.jsx` | The browser calls whatever host served the page; no IP is baked into the build |
| Errors shown in the UI | `frontend/src/App.jsx` | An unreachable API shows a message, not a blank page |
| Idempotent schema, no credentials in Git | `db/schema.sql`, `db/create-app-user.sql.example` | The schema can be re-run safely; passwords are set on the server only |

---

## 4. Architecture

```
                         Internet
          SSH :22 (your IP only) │        │ HTTP :80
                                 ▼        ▼
┌──────────────── vnet-3tier-dev  10.10.0.0/16 ──────────────────────────────┐
│                                                                            │
│  snet-public 10.10.1.0/24  [nsg-public]                                    │
│   ┌──────────────────────────┐        ┌──────────────────────────┐         │
│   │ vm-dev     10.10.1.10    │        │ vm-web     10.10.1.20    │         │
│   │ public IP: pip-vm-dev    │        │ public IP: pip-vm-web    │         │
│   │ jumpbox + build machine  │        │ Nginx :80                │         │
│   │ git, Node 24, npm        │        │  /     → React build     │         │
│   └─────────┬────────────────┘        │  /api/ → 10.10.2.10:3000 │         │
│             │ SSH :22 / rsync         └────────────┬─────────────┘         │
│             │ (to every VM)                        │ HTTP :3000            │
│             ▼                                      ▼                       │
│  snet-private 10.10.2.0/24  [nsg-private]  (no default outbound access)    │
│   ┌──────────────────────────┐        ┌──────────────────────────┐         │
│   │ vm-api     10.10.2.10    │ :3306  │ vm-db      10.10.2.20    │         │
│   │ no public IP             │───────►│ no public IP             │         │
│   │ taskapp-api (systemd)    │        │ MariaDB, bound to        │         │
│   │ Node.js :3000            │        │ 10.10.2.20:3306          │         │
│   └──────────────────────────┘        └──────────────────────────┘         │
│             │ outbound only, during setup                                  │
│             ▼                                                              │
│   natgw-3tier-dev + pip-natgw   (removed after setup)                      │
└────────────────────────────────────────────────────────────────────────────┘
```

### 4.1 A request, end to end

1. The browser opens `http://<vm-web public IP>/`. Nginx on `vm-web` returns `index.html` and the JavaScript bundle from `/var/www/taskapp`.
2. The React app calls `/api/tasks`, a relative URL, so it goes to the same host: `vm-web`.
3. Nginx matches `location /api/` and forwards the request to `http://10.10.2.10:3000/api/tasks` (`nsg-private` rule 110 allows `vm-web` → `vm-api:3000`).
4. The API on `vm-api` queries MariaDB at `10.10.2.20:3306` (`nsg-private` rule 120 allows `vm-api` → `vm-db:3306`).
5. The JSON answer travels back the same way. The browser never learns the private addresses.

### 4.2 VM summary

| VM | Subnet | Private IP | Public IP | Runs | Reachable from |
|---|---|---|---|---|---|
| `vm-dev` | public | 10.10.1.10 | `pip-vm-dev` | git, Node 24, build tools | Your IP on port 22 |
| `vm-web` | public | 10.10.1.20 | `pip-vm-web` | Nginx | Internet on port 80; `vm-dev` on 22 |
| `vm-api` | private | 10.10.2.10 | none | Node.js API (`taskapp-api`) | `vm-web` on 3000; `vm-dev` on 22 |
| `vm-db` | private | 10.10.2.20 | none | MariaDB | `vm-api` on 3306; `vm-dev` on 22 |

All four VMs: Ubuntu Server 24.04 LTS x64, size `Standard_B1s` (1 vCPU, 1 GiB RAM), admin user `azureuser`, SSH key authentication only.

---

## 5. Repository layout

| Path | Contents |
|---|---|
| `frontend/` | React app (Vite). `src/App.jsx` is the whole UI. `vite.config.js` proxies `/api` to `localhost:3000` in development |
| `backend/` | Express API in `server.js`. `.env.example` lists every setting |
| `db/schema.sql` | Creates `taskdb` and the `tasks` table. Safe to run more than once |
| `db/create-app-user.sql.example` | The application user and its grants, with a placeholder password. Copy, fill in, run, do not commit |
| `db/seed.sql` | Three sample tasks. Run once only |
| `docs/` | This document |

---

## 6. Run it locally

Requirements: Node.js 24, a local MariaDB (or MySQL) server.

```bash
# Database
sudo mariadb < db/schema.sql
cp db/create-app-user.sql.example db/create-app-user.sql   # set a password; git-ignored
sudo mariadb < db/create-app-user.sql
sudo mariadb < db/seed.sql                                 # optional, run once

# API (terminal 1)
cd backend
cp .env.example .env                                       # put the same password in DB_PASSWORD
npm install
npm run dev                                                # http://localhost:3000/api/health

# Frontend (terminal 2)
cd frontend
npm install
npm run dev                                                # open http://localhost:5173
```

In development, Vite forwards `/api` to the API on port 3000, exactly as Nginx does on Azure. The frontend code is the same in both places.

---

## 7. Network design

### 7.1 Address plan

| Range | Use |
|---|---|
| `10.10.0.0/16` | `vnet-3tier-dev`. Room for many more subnets later |
| `10.10.1.0/24` | `snet-public`: VMs with a public IP (`vm-dev`, `vm-web`) |
| `10.10.2.0/24` | `snet-private`: VMs without a public IP (`vm-api`, `vm-db`) |

Azure reserves the first four addresses and the last address of every subnet, so `.10` and `.20` are safe choices. All private IPs are **static**, because the Nginx config, the API's `DB_HOST`, the database user's host and the NSG rules all refer to them.

### 7.2 NSG rules

Each subnet has one NSG; the network cards have none. One layer is easier to reason about.

How rules are evaluated:

- Lower priority numbers are checked first; the first match wins.
- Every NSG has hidden default rules: `65000 AllowVnetInBound`, `65001 AllowAzureLoadBalancerInBound`, `65500 DenyAllInBound`.
- `AllowVnetInBound` lets every VM in the VNet reach every port on every other VM. To isolate the private tier, `nsg-private` places an explicit Deny for `VirtualNetwork` (priority 4000) before it.
- A subnet's NSG also filters traffic **between VMs in the same subnet**. That is why `vm-api` → `vm-db` needs its own rule.
- NSGs see the private destination address, even for traffic that arrived on a public IP. Rules therefore name `10.10.1.10`, not the public IP.

**nsg-public** (on `snet-public`)

| Priority | Name | Source | Destination | Port | Action |
|---|---|---|---|---|---|
| 100 | Allow-SSH-MyIP-to-dev | your public IP `/32` | `10.10.1.10` | 22/TCP | Allow |
| 110 | Allow-HTTP-to-web | `Internet` | `10.10.1.20` | 80/TCP | Allow |

`vm-dev` → `vm-web` on port 22 is allowed by the default `AllowVnetInBound` rule.

**nsg-private** (on `snet-private`)

| Priority | Name | Source | Destination | Port | Action |
|---|---|---|---|---|---|
| 100 | Allow-SSH-from-dev | `10.10.1.10` | `10.10.2.0/24` | 22/TCP | Allow |
| 110 | Allow-API-from-web | `10.10.1.20` | `10.10.2.10` | 3000/TCP | Allow |
| 120 | Allow-DB-from-api | `10.10.2.10` | `10.10.2.20` | 3306/TCP | Allow |
| 4000 | Deny-VNet-Inbound | `VirtualNetwork` | any | any | Deny |

### 7.3 Every allowed flow

| From | To | Allowed by |
|---|---|---|
| Browser | `vm-web:80` | nsg-public 110 |
| Laptop | `vm-dev:22` | nsg-public 100 |
| `vm-dev` | `vm-web:22` | nsg-public default `AllowVnetInBound` |
| `vm-dev` | `vm-api:22`, `vm-db:22` | nsg-private 100 |
| `vm-web` (Nginx) | `vm-api:3000` | nsg-private 110 |
| `vm-api` | `vm-db:3306` | nsg-private 120 |
| `vm-api`, `vm-db` | Internet (apt, NodeSource) | NAT gateway, setup only |
| `vm-web` | `vm-db:3306` | **Denied** by nsg-private 4000 |
| `vm-dev` | `vm-api:3000` | **Denied** by nsg-private 4000 |
| Internet | `vm-api`, `vm-db` | Impossible: no public IP |

---

## 8. Build the Azure environment

Each step gives the portal path and the equivalent CLI command. Run the CLI on the laptop.

Build order (each step needs the one before):

```
1. Resource group
2. NSGs and rules          subnets reference them
3. NAT gateway and its IP  the private subnet references it
4. VNet and subnets        attach the NSGs and the NAT gateway
5. VMs                     need the subnets
6. SSH access
7. VM configuration        private VMs need the NAT gateway
8. Application deployment
9. Remove the NAT gateway
```

Set variables once per terminal:

```bash
LOC=<REGION>
RG=rg-3tier-dev
VNET=vnet-3tier-dev
SIZE=Standard_B1s
KEY="$(cat ~/.ssh/azure_lab.pub)"
MYIP=$(curl -s ifconfig.me)
echo "$LOC $SIZE $MYIP"
```

> In bash, a line continues only when `\` is the **last** character. Never put a `# comment` after a `\` (see [14.7](#147-bash-line-continuations)).

### 8.0 SSH key (laptop, once)

```bash
ssh-keygen -t ed25519 -C "azure-lab" -f ~/.ssh/azure_lab
```

`azure_lab` is the private key and never leaves the laptop. `azure_lab.pub` is installed on every VM.

### 8.1 Resource group

**Portal:** Resource groups → Create → `rg-3tier-dev`, your region, tags `env=dev`, `project=3tier-lab`.

```bash
az group create -n $RG -l $LOC --tags env=dev project=3tier-lab
```

### 8.2 NSGs and rules

**Portal:** `rg-3tier-dev` → Create → *Network security group* → `nsg-public`, then `nsg-private`. Then each NSG → Inbound security rules → Add, with the values from [7.2](#72-nsg-rules).

```bash
az network nsg create -g $RG -n nsg-public -l $LOC
az network nsg create -g $RG -n nsg-private -l $LOC

az network nsg rule create -g $RG --nsg-name nsg-public -n Allow-SSH-MyIP-to-dev \
  --priority 100 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes $MYIP/32 \
  --destination-address-prefixes 10.10.1.10 --destination-port-ranges 22

az network nsg rule create -g $RG --nsg-name nsg-public -n Allow-HTTP-to-web \
  --priority 110 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes Internet \
  --destination-address-prefixes 10.10.1.20 --destination-port-ranges 80

az network nsg rule create -g $RG --nsg-name nsg-private -n Allow-SSH-from-dev \
  --priority 100 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes 10.10.1.10 \
  --destination-address-prefixes 10.10.2.0/24 --destination-port-ranges 22

az network nsg rule create -g $RG --nsg-name nsg-private -n Allow-API-from-web \
  --priority 110 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes 10.10.1.20 \
  --destination-address-prefixes 10.10.2.10 --destination-port-ranges 3000

az network nsg rule create -g $RG --nsg-name nsg-private -n Allow-DB-from-api \
  --priority 120 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes 10.10.2.10 \
  --destination-address-prefixes 10.10.2.20 --destination-port-ranges 3306

az network nsg rule create -g $RG --nsg-name nsg-private -n Deny-VNet-Inbound \
  --priority 4000 --direction Inbound --access Deny --protocol '*' \
  --source-address-prefixes VirtualNetwork --destination-port-ranges '*'
```

### 8.3 NAT gateway (temporary)

**Portal:** NAT gateways → Create → `natgw-3tier-dev`, no zone, idle timeout 4 minutes → Outbound IP: create `pip-natgw` → skip the Subnet tab → Create.

```bash
az network public-ip create -g $RG -n pip-natgw -l $LOC --sku Standard --allocation-method Static
az network nat gateway create -g $RG -n natgw-3tier-dev -l $LOC \
  --public-ip-addresses pip-natgw --idle-timeout 4
```

### 8.4 VNet and subnets

**Portal:** Virtual networks → Create → `vnet-3tier-dev` → IP addresses: `10.10.0.0/16`, delete the `default` subnet, then add:

- `snet-public`: `10.10.1.0/24`, Private subnet unticked, NAT gateway None, NSG `nsg-public`
- `snet-private`: `10.10.2.0/24`, Private subnet **ticked**, NAT gateway `natgw-3tier-dev`, NSG `nsg-private`

```bash
az network vnet create -g $RG -n $VNET -l $LOC --address-prefixes 10.10.0.0/16

az network vnet subnet create -g $RG --vnet-name $VNET -n snet-public \
  --address-prefixes 10.10.1.0/24 --network-security-group nsg-public

az network vnet subnet create -g $RG --vnet-name $VNET -n snet-private \
  --address-prefixes 10.10.2.0/24 --network-security-group nsg-private \
  --nat-gateway natgw-3tier-dev --default-outbound false
```

### 8.5 VMs

**Portal:** Virtual machines → Create → Azure virtual machine, four times.

| Setting | All VMs |
|---|---|
| Image | Ubuntu Server 24.04 LTS – x64 Gen2 (**not** "Pro") |
| Size | `Standard_B1s` |
| Authentication | SSH public key, user `azureuser`, existing key `azure_lab.pub` |
| Public inbound ports | None |
| OS disk | Standard SSD, Delete with VM |
| NIC network security group | **None** |
| Auto-shutdown | 23:00, your time zone |

| VM | Subnet | Public IP |
|---|---|---|
| `vm-dev` | `snet-public` | new `pip-vm-dev` |
| `vm-web` | `snet-public` | new `pip-vm-web` |
| `vm-api` | `snet-private` | None |
| `vm-db` | `snet-private` | None |

After creation, set each static private IP: VM → Networking → NIC → IP configurations → `ipconfig1` → Static.

```bash
create_vm () {   # name subnet ip public-ip tier
  az vm create -g $RG -n "$1" -l $LOC \
    --image Ubuntu2404 --size $SIZE \
    --vnet-name $VNET --subnet "$2" --private-ip-address "$3" \
    --public-ip-address "$4" --public-ip-sku Standard --nsg "" \
    --admin-username azureuser --ssh-key-values "$KEY" \
    --storage-sku StandardSSD_LRS \
    --os-disk-delete-option Delete --nic-delete-option Delete \
    --tags env=dev project=3tier-lab tier="$5"
  az vm auto-shutdown -g $RG -n "$1" --time 1700
}

create_vm vm-dev snet-public  10.10.1.10 pip-vm-dev dev
create_vm vm-web snet-public  10.10.1.20 pip-vm-web web
create_vm vm-api snet-private 10.10.2.10 ""         api
create_vm vm-db  snet-private 10.10.2.20 ""         db
```

| Flag | Meaning |
|---|---|
| `--image Ubuntu2404` | Ubuntu 24.04 LTS x64, the plain image (not Pro) |
| `--private-ip-address` | Static private IP; configs and NSG rules depend on it |
| `--public-ip-address ""` | No public IP |
| `--nsg ""` | No NSG on the NIC; the subnet's NSG applies |
| `--os-disk-delete-option Delete` | The disk is deleted with the VM, so no orphaned disk keeps billing |
| `--time 1700` | Auto-shutdown in UTC (17:00 UTC = 23:00 in UTC+6) |

### 8.6 SSH access

**Laptop** `~/.ssh/config` (then `chmod 600 ~/.ssh/config`):

```
Host vm-dev
    HostName <vm-dev public IP>
    User azureuser
    IdentityFile ~/.ssh/azure_lab

Host vm-web vm-api vm-db
    User azureuser
    IdentityFile ~/.ssh/azure_lab
    ProxyJump vm-dev

Host vm-web
    HostName 10.10.1.20
Host vm-api
    HostName 10.10.2.10
Host vm-db
    HostName 10.10.2.20
```

`ProxyJump` opens the connection to `vm-dev` first and tunnels through it. `vm-dev` only forwards encrypted traffic; the laptop's private key is never copied to it.

**vm-dev → other VMs.** `vm-dev` deploys to the other VMs, so it needs its own key. Create a deploy key on `vm-dev` and install its public half on the three other VMs:

```bash
# on vm-dev
ssh-keygen -t ed25519 -C "vm-dev-deploy" -f ~/.ssh/deploy -N ""
cat ~/.ssh/deploy.pub                     # copy this line

# on the laptop
DEPLOY_KEY="<the line you copied>"
for vm in vm-web vm-api vm-db; do
  az vm user update -g $RG -n $vm --username azureuser --ssh-key-value "$DEPLOY_KEY"
done
```

`vm-dev` `~/.ssh/config`:

```
Host vm-web
    HostName 10.10.1.20
Host vm-api
    HostName 10.10.2.10
Host vm-db
    HostName 10.10.2.20
Host vm-web vm-api vm-db
    User azureuser
    IdentityFile ~/.ssh/deploy
```

A separate key means `vm-dev`'s access can be revoked without touching the laptop's key. Agent forwarding (`ssh -A`) also works, but it lets anyone with root on `vm-dev` use your laptop key while you are connected.

Test from the laptop:

```bash
ssh vm-dev 'hostname'
ssh vm-api 'hostname'                     # through vm-dev
ssh vm-dev 'ssh vm-db hostname'           # vm-dev's own key
```

---

## 9. Configure the VMs

The NAT gateway must still be attached to `snet-private` for this section.

### 9.1 vm-dev: build tools

```bash
ssh vm-dev
sudo apt update && sudo apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs git rsync

# 1 GiB RAM is tight for npm and Vite: add 2 GiB swap
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

git clone <repository URL> ~/azure-3tier-app
```

### 9.2 vm-db

```bash
ssh vm-db
curl -s ifconfig.me; echo                 # prints pip-natgw's address: outbound goes through the NAT gateway
sudo apt update && sudo apt upgrade -y
sudo apt install -y mariadb-server
sudo mariadb-secure-installation
```

`mariadb-secure-installation` answers: current root password → Enter; switch to unix_socket → `n`; change root password → `n`; then `Y` to the rest (remove anonymous users, disallow remote root login, remove test database, reload privileges).

Make MariaDB listen on the private IP, so `vm-api` can reach it:

```bash
sudo sed -i 's/^bind-address.*/bind-address = 10.10.2.20/' /etc/mysql/mariadb.conf.d/50-server.cnf
sudo systemctl restart mariadb
sudo ss -ltnp | grep 3306                 # expect 10.10.2.20:3306
```

Binding to `10.10.2.20` rather than `0.0.0.0` means MariaDB is not listening on any other interface. The NSG then limits who can reach that one address.

### 9.3 vm-api

```bash
ssh vm-api
sudo apt update && sudo apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs rsync
node -v

# Service account: cannot log in, owns only the app
sudo useradd --system --no-create-home --shell /usr/sbin/nologin taskapp
sudo mkdir -p /opt/taskapp/backend /etc/taskapp
sudo chown -R taskapp:taskapp /opt/taskapp
sudo chown root:taskapp /etc/taskapp && sudo chmod 750 /etc/taskapp
```

If the API is ever compromised, the attacker has the rights of `taskapp`, not `azureuser`'s `sudo`.

`systemd` unit, `/etc/systemd/system/taskapp-api.service`:

```ini
[Unit]
Description=Task Tracker API (Node.js)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=taskapp
Group=taskapp
WorkingDirectory=/opt/taskapp/backend
EnvironmentFile=/etc/taskapp/backend.env
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable taskapp-api        # starts at boot; first start happens after deployment
```

| Setting | Meaning |
|---|---|
| `User=taskapp` | Runs as the service account, not root |
| `EnvironmentFile=` | Loads configuration and the DB password from a file outside the code folder |
| `Restart=on-failure` | Restarts the process if it crashes |
| `NoNewPrivileges`, `ProtectSystem`, `ProtectHome`, `PrivateTmp` | Basic sandboxing: the process cannot gain privileges or write to system folders and home directories |

### 9.4 vm-web

`vm-web` has its own public IP, so it reaches the internet without the NAT gateway.

```bash
ssh vm-web
sudo apt update && sudo apt upgrade -y
sudo apt install -y nginx rsync
sudo mkdir -p /var/www/taskapp
```

Nginx site, `/etc/nginx/sites-available/taskapp`:

```nginx
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

    root /var/www/taskapp;
    index index.html;

    location /api/ {
        proxy_pass http://10.10.2.10:3000;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_read_timeout    30s;
    }

    location /assets/ {
        expires 30d;
        add_header Cache-Control "public, immutable";
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

```bash
sudo ln -sf /etc/nginx/sites-available/taskapp /etc/nginx/sites-enabled/taskapp
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

| Part | Meaning |
|---|---|
| `proxy_pass http://10.10.2.10:3000;` | No trailing slash, so `/api/tasks` is forwarded as `/api/tasks`. With a trailing slash Nginx would strip `/api` |
| `X-Forwarded-For` | Passes the browser's IP to the API (read because of `trust proxy`) |
| `location /assets/` | Vite puts a content hash in asset file names, so they can be cached for 30 days |
| `try_files ... /index.html` | Unknown paths return the React app instead of 404 |
| `nginx -t` before `reload` | A broken config is rejected and the running site stays up |

---

## 10. Deploy the application

All builds happen on `vm-dev`. Only the results are copied to the other VMs.

### 10.1 Database schema and app user

```bash
# on vm-dev
cd ~/azure-3tier-app
scp db/schema.sql vm-db:/tmp/

# on vm-db
sudo mariadb < /tmp/schema.sql
sudo mariadb -e "
  CREATE USER IF NOT EXISTS 'taskuser'@'10.10.2.10' IDENTIFIED BY '<strong-password>';
  GRANT SELECT, INSERT, UPDATE, DELETE ON taskdb.* TO 'taskuser'@'10.10.2.10';
  FLUSH PRIVILEGES;"
```

The user is `'taskuser'@'10.10.2.10'`: it can log in only from `vm-api`. The grants cover data operations on `taskdb` only; the app cannot create or drop tables. Least privilege at the database layer, on top of the NSG at the network layer.

### 10.2 API configuration

```bash
# on vm-api
sudo tee /etc/taskapp/backend.env > /dev/null <<'EOF'
NODE_ENV=production
PORT=3000
DB_HOST=10.10.2.20
DB_PORT=3306
DB_NAME=taskdb
DB_USER=taskuser
DB_PASSWORD=<strong-password>
EOF
sudo chown root:taskapp /etc/taskapp/backend.env
sudo chmod 640 /etc/taskapp/backend.env
```

Owner `root`, group `taskapp`, mode `640`: root can edit it, the service can read it, nobody else can.

### 10.3 Ship the backend

`vm-api` loses internet access in [section 11](#11-remove-the-nat-gateway), so dependencies are installed on `vm-dev` and copied with the code.

```bash
# on vm-dev
cd ~/azure-3tier-app && git pull
cd backend && npm ci --omit=dev && cd ..
rsync -az --delete --exclude .env backend/ vm-api:/tmp/taskapp-backend/
ssh vm-api 'sudo rsync -a --delete /tmp/taskapp-backend/ /opt/taskapp/backend/ \
  && sudo chown -R taskapp:taskapp /opt/taskapp \
  && sudo systemctl restart taskapp-api \
  && sleep 2 && curl -fsS localhost:3000/api/health'
```

| Part | Meaning |
|---|---|
| `npm ci --omit=dev` | Clean install from `package-lock.json`, production dependencies only |
| `rsync -az --delete` | Copies changed files, compressed; removes files deleted from the source |
| `--exclude .env` | Never ships a development `.env` |
| Copy to `/tmp` first | `azureuser` cannot write to `/opt/taskapp`; `sudo rsync` moves the files into place |
| `curl .../api/health` | Proves the API started and reaches the database |

### 10.4 Ship the frontend

```bash
# on vm-dev
cd ~/azure-3tier-app/frontend && npm ci && npm run build && cd ..
rsync -az --delete frontend/dist/ vm-web:/tmp/taskapp-web/
ssh vm-web 'sudo rsync -a --delete /tmp/taskapp-web/ /var/www/taskapp/ \
  && sudo chown -R www-data:www-data /var/www/taskapp'
```

No Nginx reload is needed for new static files.

---

## 11. Remove the NAT gateway

Once packages are installed and the backend is deployed, `vm-api` and `vm-db` do not need the internet. Removing the NAT gateway stops its hourly charge and leaves the private VMs with no path out.

**Portal:** `vnet-3tier-dev` → Subnets → `snet-private` → NAT gateway: None → Save. Then delete `natgw-3tier-dev` and `pip-natgw`.

```bash
az network vnet subnet update -g $RG --vnet-name $VNET -n snet-private --remove natGateway
az network nat gateway delete -g $RG -n natgw-3tier-dev
az network public-ip delete -g $RG -n pip-natgw
```

To patch or install packages later: recreate it ([8.3](#83-nat-gateway-temporary)), attach it with `az network vnet subnet update ... --nat-gateway natgw-3tier-dev`, do the work, remove it again.

Code deployments do **not** need the NAT gateway: they come from `vm-dev` over SSH.

---

## 12. Verify

### 12.1 Application

```bash
curl http://<vm-web public IP>/api/health
```

Expect `{"status":"ok","db":"connected","server":"vm-api"}`. `server` is `vm-api`'s hostname, which proves the request crossed from `vm-web` to `vm-api`, and `connected` proves `vm-api` reached `vm-db`.

Then open `http://<vm-web public IP>` in a browser. Add, tick and delete tasks, and refresh to confirm they persist.

### 12.2 Isolation

| Test | Run on | Expected | Proves |
|---|---|---|---|
| `nc -zv 10.10.2.10 3000` | `vm-web` | succeeds | nsg-private 110 |
| `nc -zv 10.10.2.20 3306` | `vm-api` | succeeds | nsg-private 120 |
| `nc -zv -w 5 10.10.2.20 3306` | `vm-web` | times out | web tier cannot reach the database |
| `nc -zv -w 5 10.10.2.10 3000` | `vm-dev` | times out | jumpbox has SSH only |
| `curl -m 5 http://<vm-web IP>:3000` | laptop | times out | API not exposed |
| `ssh -o ConnectTimeout=5 azureuser@<vm-web IP>` | laptop | times out | only `vm-dev` accepts SSH from outside |
| `curl -m 5 https://ifconfig.me` | `vm-api` | times out (after section 11) | no outbound path |
| `ssh vm-db` | laptop | works | jumpbox path |

### 12.3 In the portal

- Each VM → Networking → Network settings: effective rules show only the subnet NSG.
- Network Watcher → IP flow verify: test `10.10.1.20 → 10.10.2.20:3306`. The result names the rule that denies it (`Deny-VNet-Inbound`).

---

## 13. Day-to-day operations

| Task | Command |
|---|---|
| Stop all VMs (stops compute billing) | `for vm in vm-web vm-api vm-db vm-dev; do az vm deallocate -g $RG -n $vm --no-wait; done` |
| Start all VMs (database first) | `for vm in vm-db vm-api vm-web vm-dev; do az vm start -g $RG -n $vm; done` |
| API status | `ssh vm-api 'systemctl status taskapp-api'` |
| API logs, live | `ssh vm-api 'sudo journalctl -u taskapp-api -f'` |
| Nginx logs | `ssh vm-web 'sudo tail -f /var/log/nginx/access.log /var/log/nginx/error.log'` |
| MariaDB status | `ssh vm-db 'systemctl status mariadb'` |
| Database shell | `ssh vm-db 'sudo mariadb taskdb'` |
| Backup | `ssh vm-db 'sudo mariadb-dump taskdb' > taskdb-$(date +%F).sql` |
| Redeploy | `ssh vm-dev`, then [10.3](#103-ship-the-backend) and/or [10.4](#104-ship-the-frontend) |

Stop VMs from Azure (portal **Stop** or `az vm deallocate`), not with `sudo shutdown`. A VM shut down from inside Linux stays allocated and keeps billing.

If you only start `vm-api` before `vm-db`, the API still starts; `/api/health` returns 503 until the database is up, then recovers by itself.

---

## 14. Problems met and how they were solved

These happened while building this lab.

### 14.1 `QuotaExceeded`: Total Regional Cores

Free accounts have **4 vCPUs per region**. Every VM that exists counts, **running or stopped**; only deleting a VM frees its vCPUs. Four `B1s` VMs use exactly 4, so there is no room for a larger size or a fifth VM.

```bash
az vm list -d --query "[].{Name:name, RG:resourceGroup, Size:hardwareProfile.vmSize, State:powerState}" -o table
az vm list-usage -l $LOC --query "[?name.value=='cores']" -o table
```

Check **all** resource groups: VMs left over from other labs count too.

### 14.2 VM size not available

| Error | Meaning | Fix |
|---|---|---|
| `NotAvailableForSubscription` | The size is restricted for this subscription type in that region | Different size or region |
| `SkuNotAvailable` … capacity restrictions | Azure has no spare hardware for that size there right now | Different size, zone or region, or wait |

East US had capacity restrictions on all three free sizes (B1s, B2ats v2, B2pts v2), so the lab moved to a less busy region. To check a region at no cost: Create VM wizard → choose the region → Size → *See all sizes* → search for the size, then close the wizard.

### 14.3 The portal picked a different size or image

The first VMs were created as `Standard_D2nls_v6` (2 vCPUs, not free) with an **Ubuntu Pro** image (extra licence charge). Check the **Size** and **Image** lines on the Review page before clicking Create.

```bash
az vm list -d -g $RG --query "[].{Name:name, Size:hardwareProfile.vmSize, Image:storageProfile.imageReference.sku}" -o table
```

### 14.4 Resizing down to B1s failed

A VM size also decides which features the VM can use. Moving from a v6 size to B1s was blocked by:

| Error | Cause | Fix |
|---|---|---|
| `VMSizeIsNotPermittedToEnableAcceleratedNetworking` | The NIC had accelerated networking on; B1s does not support it | Deallocate, then `az network nic update --ids <nic-id> --accelerated-networking false` |
| Disk controller / NVMe | v6 sizes attach disks over NVMe; B1s supports SCSI only | `az vm update --size Standard_B1s --disk-controller-type SCSI` while deallocated |

When several settings conflict, deleting and recreating the VM is often quicker than resizing.

### 14.5 SSH

| Symptom | Cause | Fix |
|---|---|---|
| `Could not resolve hostname vm-api` | No `Host` block in `~/.ssh/config` | Add it ([8.6](#86-ssh-access)) |
| `vm-dev` times out | Your public IP changed; nsg-public rule 100 no longer matches | Update the rule's source to your new IP |
| `vm-web` times out from the laptop directly | Expected: only `vm-dev` accepts SSH from the internet | Use `ssh vm-web` (goes through `vm-dev`) |
| `REMOTE HOST IDENTIFICATION HAS CHANGED` | Same IP, new VM | `ssh-keygen -R <ip>` |
| `Permission denied (publickey)` from `vm-dev` to another VM | Deploy key not installed on that VM | `az vm user update ... --ssh-key-value` ([8.6](#86-ssh-access)) |

### 14.6 Application

| Symptom | Check |
|---|---|
| Browser shows `502 Bad Gateway` | API down or listening on localhost only: `ssh vm-api 'systemctl status taskapp-api; sudo ss -ltnp \| grep 3000'` |
| `504 Gateway Timeout` | nsg-private rule 110; the IP `10.10.2.10` in the Nginx config |
| Health: `connect ETIMEDOUT` | nsg-private rule 120, or MariaDB not bound to `10.10.2.20` |
| Health: `connect ECONNREFUSED 10.10.2.20:3306` | MariaDB stopped, or still bound to `127.0.0.1`: `ssh vm-db 'sudo ss -ltnp \| grep 3306'` |
| Health: `Access denied for user 'taskuser'@'10.10.2.10'` | User created with the wrong host (`localhost`), or password differs from `/etc/taskapp/backend.env` |
| Page loads, refresh on a sub-path gives 404 | `try_files ... /index.html` in the Nginx config |
| API calls return 404 from Nginx | Trailing slash on `proxy_pass` strips `/api` |
| `npm ci` fails on `vm-api` | Expected: no internet. Build on `vm-dev` and ship `node_modules` |
| `npm ci` or `vite build` killed on `vm-dev` | Out of memory; add the swap file ([9.1](#91-vm-dev-build-tools)) |

### 14.7 bash line continuations

`az ... \  # comment` breaks the command: the `\` escapes the space, not the newline. Keep comments on their own lines.

---

## 15. Cost and teardown

| Item | Cost on a free account |
|---|---|
| VNet, subnets, NSGs | Free |
| `B1s` VMs | 750 free hours per month for the first 12 months, **shared across all B1s VMs**. One VM running all month uses them; four VMs use them in about a week. Deallocate when not working |
| OS disks, public IPs | Small charges, covered by the starting credit |
| NAT gateway and its IP | Billed per hour even when idle; delete after setup |
| Sizes outside the free list, Ubuntu Pro images | Billed; avoid |

Set a budget alert: Cost Management → Budgets → Add, e.g. $5 with an email at 80%.

Delete everything:

```bash
az group delete -n rg-3tier-dev --yes --no-wait
```

Rebuild later by repeating sections 8 to 11.

---

## 16. What comes next

Each later lab replaces one manual piece of this setup with the managed or automated version.

| Lab | Change |
|---|---|
| Infrastructure as code | The CLI commands in section 8 become Bicep or Terraform |
| CI/CD | Azure Pipelines or GitHub Actions replace the manual build on `vm-dev` |
| Containers | The API gets a Dockerfile, images go to Azure Container Registry |
| High availability | Two web and two API VMs across availability zones behind a load balancer, probing `/api/health` |
| PaaS | API on App Service with VNet integration, database on Azure Database for MySQL Flexible Server |
| Secure access | Azure Bastion replaces `vm-dev` as the jumpbox; Key Vault holds the database password |
| Operations | Azure Monitor, Log Analytics, alerts on `/api/health`, VM backups |
