use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("ih-gateway: {err}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::var("IH_ALLOW_CORE_DUMPS").ok().as_deref() != Some("1") {
        disable_core_dumps();
    }
    let key = ih_gateway::load_master_key_from_env()?;
    ih_providers_openai::touch();
    ih_providers_anthropic::touch();
    ih_modalities_reserved::touch();

    let config = ih_gateway::Config::from_env(key)?;
    let public = TcpListener::bind(config.public_bind).await?;
    let admin = TcpListener::bind(config.admin_bind).await?;
    eprintln!(
        "ih-gateway listening on {} admin {}",
        public.local_addr()?,
        admin.local_addr()?
    );
    ih_gateway::serve_with(public, admin, config).await?;
    Ok(())
}

fn disable_core_dumps() {
    unsafe {
        let limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        let _ = libc::setrlimit(libc::RLIMIT_CORE, &limit);
    }
}

#[cfg(test)]
mod tests {
    use super::disable_core_dumps;

    #[test]
    fn core_dumps_are_disabled_unless_the_operator_opts_in() {
        disable_core_dumps();
        let mut limit = libc::rlimit {
            rlim_cur: 1,
            rlim_max: 1,
        };
        unsafe {
            libc::getrlimit(libc::RLIMIT_CORE, &mut limit);
        }
        assert_eq!(limit.rlim_cur, 0);
    }
}
