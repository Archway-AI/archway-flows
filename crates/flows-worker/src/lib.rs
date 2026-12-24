use std::sync::Once;

pub fn init_crypto_provider() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        #[allow(
            deprecated,
            reason = "Use the ring provider required by the worker TLS profile"
        )]
        rustls::crypto::ring::default_provider()
            .install_default()
            .ok();
    });
}

pub mod activities;
pub mod bridge;
pub mod connect;
pub mod control_plane;
pub mod ledger;
pub mod limits;
pub mod outbound;
pub mod secrets;
pub mod shadow;
pub mod workflow;
