"""Find three test-only bridge ranges without relying on Docker's default pool."""

import json
import secrets
import subprocess
from ipaddress import ip_network


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def occupied():
    for route in json.loads(output("ip", "-j", "-4", "route", "show", "table", "all")):
        if route["dst"] != "default":
            yield ip_network(route["dst"])
    ids = output("docker", "network", "ls", "-q").split()
    if ids:
        for network in json.loads(output("docker", "network", "inspect", *ids)):
            for config in network["IPAM"]["Config"] or []:
                if config.get("Subnet"):
                    yield ip_network(config["Subnet"], strict=False)


def select(blocked):
    # Randomize the starting point for concurrent runs. Docker IPAM still
    # rejects overlapping allocations if another job wins the race.
    pool = ip_network("10.0.0.0/8")
    count = pool.num_addresses // 256
    start = secrets.randbelow(count)
    for offset in range(count):
        block = ip_network((pool[(start + offset) % count * 256], 24))
        if not any(block.overlaps(other) for other in blocked):
            return list(block.subnets(new_prefix=28))[:3]
    raise SystemExit("No unused /24 in 10.0.0.0/8 for the snapshot test")


if __name__ == "__main__":
    print(*select(set(occupied())))
