variable "do_token" { type = string; sensitive = true }
variable "ssh_fingerprint" { type = string }
variable "admin_cidr" { type = string; description = "Temporary SSH source CIDR; set to empty after Tailscale SSH works" }
variable "droplet_name" { type = string; default = "ai-boyfriend-harness" }
