terraform {
  required_version = ">= 1.8.0"
  required_providers {
    digitalocean = { source = "digitalocean/digitalocean", version = "~> 2.0" }
  }
}

provider "digitalocean" { token = var.do_token }

resource "digitalocean_droplet" "companion" {
  name       = var.droplet_name
  region     = "sfo3"
  size       = "s-1vcpu-1gb"
  image      = "ubuntu-24-04-x64"
  monitoring = true
  backups    = false
  ssh_keys   = [var.ssh_fingerprint]
  tags       = ["ai-boyfriend-harness"]
  user_data  = file("${path.module}/cloud-init.yaml")
  lifecycle { prevent_destroy = true }
}

resource "digitalocean_firewall" "companion" {
  name        = "ai-boyfriend-harness-private"
  droplet_ids = [digitalocean_droplet.companion.id]

  dynamic "inbound_rule" {
    for_each = var.admin_cidr == "" ? [] : [var.admin_cidr]
    content {
      protocol         = "tcp"
      port_range       = "22"
      source_addresses = [inbound_rule.value]
    }
  }
  outbound_rule { protocol = "tcp" port_range = "1-65535" destination_addresses = ["0.0.0.0/0", "::/0"] }
  outbound_rule { protocol = "udp" port_range = "1-65535" destination_addresses = ["0.0.0.0/0", "::/0"] }
  outbound_rule { protocol = "icmp" destination_addresses = ["0.0.0.0/0", "::/0"] }
}

output "droplet_ip" { value = digitalocean_droplet.companion.ipv4_address }
