use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("ih-gateway: {err}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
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
