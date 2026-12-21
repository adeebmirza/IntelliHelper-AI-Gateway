//! Project IP allowlists and the trusted-proxy rule.
//!
//! The check is a CIDR compare in memory. An untrusted peer is the address
//! the allowlist sees, whatever `X-Forwarded-For` says.

use std::net::IpAddr;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    network: IpAddr,
    prefix: u8,
}

impl Cidr {
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let (address, prefix) = match text.split_once('/') {
            Some((address, prefix)) => (address, Some(prefix)),
            None => (text, None),
        };
        let network = address.parse::<IpAddr>().ok()?;
        let bits = match network {
            IpAddr::V4(_) => 32,
            IpAddr::V6(_) => 128,
        };
        let prefix = match prefix {
            Some(value) => value.parse::<u8>().ok().filter(|value| *value <= bits)?,
            None => bits,
        };
        Some(Self {
            network: mask(network, prefix),
            prefix,
        })
    }

    /// A v4-mapped v6 address is also compared as the v4 address it is.
    pub fn contains(&self, address: IpAddr) -> bool {
        if self.matches(address) {
            return true;
        }
        match address {
            IpAddr::V6(v6) => v6
                .to_ipv4_mapped()
                .is_some_and(|v4| self.matches(IpAddr::V4(v4))),
            IpAddr::V4(_) => false,
        }
    }

    fn matches(&self, address: IpAddr) -> bool {
        match (self.network, address) {
            (IpAddr::V4(_), IpAddr::V4(_)) | (IpAddr::V6(_), IpAddr::V6(_)) => {
                mask(address, self.prefix) == self.network
            }
            _ => false,
        }
    }
}

fn mask(address: IpAddr, prefix: u8) -> IpAddr {
    match address {
        IpAddr::V4(v4) => {
            let bits = u32::from(v4);
            let keep = if prefix == 0 {
                0
            } else {
                bits & (u32::MAX << (32 - u32::from(prefix)))
            };
            IpAddr::V4(keep.into())
        }
        IpAddr::V6(v6) => {
            let mut bytes = v6.octets();
            for (index, byte) in bytes.iter_mut().enumerate() {
                let bit = index as u8 * 8;
                *byte = if bit >= prefix {
                    0
                } else if prefix - bit >= 8 {
                    *byte
                } else {
                    *byte & (0xffu8 << (8 - (prefix - bit)))
                };
            }
            IpAddr::V6(bytes.into())
        }
    }
}

/// `IH_TRUSTED_PROXY_CIDRS`. An entry that does not parse is not trusted,
/// which makes a typo deny rather than allow.
#[derive(Clone, Debug, Default)]
pub struct TrustedProxies(Vec<Cidr>);

impl TrustedProxies {
    pub fn parse(text: &str) -> Self {
        Self(text.split(',').filter_map(Cidr::parse).collect())
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn contains(&self, address: IpAddr) -> bool {
        self.0.iter().any(|cidr| cidr.contains(address))
    }
}

/// The address an allowlist sees. `None` when a trusted proxy named
/// something that is not an address: the caller denies rather than guess.
pub fn client_address(
    peer: IpAddr,
    forwarded_for: Option<&str>,
    trusted: &TrustedProxies,
) -> Option<IpAddr> {
    if !trusted.contains(peer) {
        return Some(peer);
    }
    let Some(header) = forwarded_for else {
        return Some(peer);
    };
    for entry in header.split(',').rev() {
        let address = entry.trim().parse::<IpAddr>().ok()?;
        if !trusted.contains(address) {
            return Some(address);
        }
    }
    Some(peer)
}

/// One project's `ip_allowlist`. An entry that does not parse never matches,
/// so a malformed allowlist can only deny more than it was meant to.
#[derive(Clone, Debug, Default)]
pub struct IpAllowlist {
    cidrs: Vec<Cidr>,
    configured: bool,
}

impl IpAllowlist {
    pub fn parse<S: AsRef<str>>(entries: &[S]) -> Self {
        Self {
            cidrs: entries
                .iter()
                .filter_map(|entry| Cidr::parse(entry.as_ref()))
                .collect(),
            configured: !entries.is_empty(),
        }
    }

    pub fn permits(&self, address: Option<IpAddr>) -> bool {
        if !self.configured {
            return true;
        }
        match address {
            Some(address) => self.cidrs.iter().any(|cidr| cidr.contains(address)),
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    #[test]
    fn a_cidr_matches_inside_and_outside_its_range() {
        let cidr = Cidr::parse("203.0.113.0/24").unwrap();
        assert!(cidr.contains(ip("203.0.113.10")));
        assert!(cidr.contains(ip("203.0.113.255")));
        assert!(!cidr.contains(ip("203.0.114.10")));
        assert!(!cidr.contains(ip("198.51.100.10")));
        assert!(!cidr.contains(ip("2001:db8::1")));
    }

    #[test]
    fn a_bare_address_is_a_single_host() {
        let cidr = Cidr::parse("203.0.113.7").unwrap();
        assert!(cidr.contains(ip("203.0.113.7")));
        assert!(!cidr.contains(ip("203.0.113.8")));
    }

    #[test]
    fn a_zero_prefix_matches_the_whole_family() {
        assert!(Cidr::parse("0.0.0.0/0")
            .unwrap()
            .contains(ip("198.51.100.1")));
        assert!(!Cidr::parse("0.0.0.0/0")
            .unwrap()
            .contains(ip("2001:db8::1")));
        assert!(Cidr::parse("::/0").unwrap().contains(ip("2001:db8::1")));
        assert!(Cidr::parse("::/0")
            .unwrap()
            .contains(ip("::ffff:203.0.113.10")));
    }

    #[test]
    fn an_odd_v6_prefix_masks_the_partial_byte() {
        let cidr = Cidr::parse("2001:db8::/65").unwrap();
        assert!(cidr.contains(ip("2001:db8:0:0:7fff:ffff:ffff:ffff")));
        assert!(!cidr.contains(ip("2001:db8:0:0:8000::")));
    }

    #[test]
    fn a_mapped_address_is_compared_as_v4() {
        let cidr = Cidr::parse("203.0.113.0/24").unwrap();
        assert!(cidr.contains(ip("::ffff:203.0.113.10")));
        assert!(!cidr.contains(ip("::ffff:198.51.100.10")));
        let mapped = Cidr::parse("::ffff:203.0.113.0/120").unwrap();
        assert!(mapped.contains(ip("::ffff:203.0.113.10")));
        assert!(!mapped.contains(ip("::ffff:198.51.100.10")));
        assert!(
            !mapped.contains(ip("203.0.113.10")),
            "a v4 peer is not inside a v6 range"
        );
    }

    #[test]
    fn a_prefix_past_the_family_width_is_not_a_cidr() {
        assert!(Cidr::parse("203.0.113.0/33").is_none());
        assert!(Cidr::parse("2001:db8::/129").is_none());
        assert!(Cidr::parse("203.0.113.0/abc").is_none());
        assert!(Cidr::parse("not-an-address").is_none());
        assert!(Cidr::parse("").is_none());
        assert!(Cidr::parse("203.0.113.0/24/8").is_none());
    }

    #[test]
    fn an_untrusted_peer_is_the_address_checked() {
        let trusted = TrustedProxies::default();
        assert_eq!(
            client_address(ip("198.51.100.5"), Some("203.0.113.10"), &trusted),
            Some(ip("198.51.100.5"))
        );
        assert_eq!(
            client_address(ip("198.51.100.5"), None, &trusted),
            Some(ip("198.51.100.5"))
        );
    }

    #[test]
    fn a_trusted_peer_reports_the_first_untrusted_hop() {
        let trusted = TrustedProxies::parse("127.0.0.0/8, 10.0.0.0/8");
        assert_eq!(
            client_address(ip("127.0.0.1"), Some("203.0.113.10"), &trusted),
            Some(ip("203.0.113.10"))
        );
        assert_eq!(
            client_address(
                ip("127.0.0.1"),
                Some("203.0.113.10, 10.1.2.3, 127.0.0.9"),
                &trusted
            ),
            Some(ip("203.0.113.10"))
        );
    }

    #[test]
    fn a_trusted_peer_without_a_header_is_the_peer() {
        let trusted = TrustedProxies::parse("127.0.0.0/8");
        assert_eq!(
            client_address(ip("127.0.0.1"), None, &trusted),
            Some(ip("127.0.0.1"))
        );
    }

    #[test]
    fn a_header_of_trusted_hops_only_falls_back_to_the_peer() {
        let trusted = TrustedProxies::parse("127.0.0.0/8");
        assert_eq!(
            client_address(ip("127.0.0.1"), Some("127.0.0.2, 127.0.0.3"), &trusted),
            Some(ip("127.0.0.1"))
        );
    }

    #[test]
    fn a_header_that_is_not_addresses_is_denied() {
        let trusted = TrustedProxies::parse("127.0.0.0/8");
        assert_eq!(
            client_address(ip("127.0.0.1"), Some("203.0.113.10, unknown"), &trusted),
            None
        );
        assert_eq!(client_address(ip("127.0.0.1"), Some(""), &trusted), None);
    }

    #[test]
    fn an_empty_allowlist_permits_every_address() {
        let allowlist = IpAllowlist::parse::<String>(&[]);
        assert!(allowlist.permits(Some(ip("198.51.100.5"))));
        assert!(allowlist.permits(None));
    }

    #[test]
    fn a_configured_allowlist_permits_only_its_ranges() {
        let allowlist = IpAllowlist::parse(&["203.0.113.0/24".to_string()]);
        assert!(allowlist.permits(Some(ip("203.0.113.10"))));
        assert!(!allowlist.permits(Some(ip("198.51.100.5"))));
        assert!(!allowlist.permits(None));
    }

    #[test]
    fn an_allowlist_of_unparseable_entries_denies_everything() {
        let allowlist = IpAllowlist::parse(&["everywhere".to_string()]);
        assert!(!allowlist.permits(Some(ip("203.0.113.10"))));
        assert!(!allowlist.permits(None));
    }

    #[test]
    fn trusted_proxy_entries_that_do_not_parse_are_not_trusted() {
        let trusted = TrustedProxies::parse("127.0.0.0/8, typo");
        assert!(trusted.contains(ip("127.0.0.1")));
        assert!(!trusted.contains(ip("10.0.0.1")));
        assert!(!TrustedProxies::parse("").contains(ip("127.0.0.1")));
        assert!(TrustedProxies::parse("").is_empty());
    }
}
