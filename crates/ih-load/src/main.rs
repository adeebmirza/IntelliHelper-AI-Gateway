use ih_load::{execute, Plan, Report, CI_OVERHEAD_P99_SECONDS};
use std::net::SocketAddr;

const USAGE: &str = "\
ih-load --target 127.0.0.1:8080 --metrics 127.0.0.1:8081 --rps 300 --seconds 15
          [--concurrency 32] [--body-bytes 1024]

Sends rps * seconds chat requests and exits 0 only when every response is 2xx,
the overhead histogram count matches, and its p99 le is below 0.015 seconds.
";

#[tokio::main]
async fn main() {
    let plan = match parse(std::env::args().skip(1)) {
        Ok(plan) => plan,
        Err(err) if err == "help" => {
            eprintln!("{USAGE}");
            std::process::exit(0);
        }
        Err(err) => {
            eprintln!("ih-load: {err}");
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    };
    match execute(&plan).await {
        Ok(report) => finish(report),
        Err(err) => {
            eprintln!("ih-load: {err}");
            std::process::exit(1);
        }
    }
}

fn finish(report: Report) {
    let p99 = report
        .p99_le
        .map(|value| value.to_string())
        .unwrap_or_else(|| "none".to_string());
    println!(
        "requests={} ok={} client_errors={} server_errors={} transport_errors={} histogram_count={} p99_le={} limit={}",
        report.requests,
        report.ok,
        report.client_errors,
        report.server_errors,
        report.transport_errors,
        report.histogram_count,
        p99,
        CI_OVERHEAD_P99_SECONDS
    );
    if !report.passed() {
        std::process::exit(1);
    }
}

fn parse(args: impl Iterator<Item = String>) -> Result<Plan, String> {
    let mut target = None;
    let mut metrics = None;
    let mut rps = None;
    let mut seconds = None;
    let mut concurrency = 32usize;
    let mut body_bytes = 1024usize;
    let mut args = args.peekable();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => return Err("help".to_string()),
            "--target" => target = Some(required(&mut args, "--target")?),
            "--metrics" => metrics = Some(required(&mut args, "--metrics")?),
            "--rps" => rps = Some(number(&mut args, "--rps")?),
            "--seconds" => seconds = Some(number(&mut args, "--seconds")?),
            "--concurrency" => concurrency = number(&mut args, "--concurrency")?,
            "--body-bytes" => body_bytes = number(&mut args, "--body-bytes")?,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(Plan {
        target: socket(target, "--target")?,
        metrics: socket(metrics, "--metrics")?,
        rps: rps.ok_or("--rps is required")?,
        seconds: seconds.ok_or("--seconds is required")?,
        concurrency,
        body_bytes,
    })
}

fn required(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    args.next().ok_or_else(|| format!("{flag} needs a value"))
}

fn number<T: std::str::FromStr>(
    args: &mut impl Iterator<Item = String>,
    flag: &str,
) -> Result<T, String> {
    let text = required(args, flag)?;
    text.parse().map_err(|_| format!("{flag} is not a number"))
}

fn socket(value: Option<String>, flag: &str) -> Result<SocketAddr, String> {
    let text = value.ok_or_else(|| format!("{flag} is required"))?;
    text.parse()
        .map_err(|_| format!("{flag} is not a socket address"))
}
