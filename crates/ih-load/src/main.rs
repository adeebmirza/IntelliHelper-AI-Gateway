use ih_load::{execute, execute_streams, Plan, Report, StreamReport, CI_OVERHEAD_P99_SECONDS};
use std::net::SocketAddr;

const USAGE: &str = "\
ih-load --target 127.0.0.1:8080 --metrics 127.0.0.1:8081 --rps 300 --seconds 15
          [--concurrency 32] [--body-bytes 1024] [--api-key TOKEN]
ih-load --mode stream --target 127.0.0.1:8080 --concurrency 1000 --seconds 45

Load mode sends rps * seconds chat requests and exits 0 only when every
response is 2xx, the overhead histogram count matches, and its p99 le is
below 0.015 seconds. Stream mode holds one request per worker until the
upstream closes and exits 0 only when every stream is 2xx.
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
    if plan.stream {
        match execute_streams(&plan).await {
            Ok(report) => finish_stream(report),
            Err(err) => {
                eprintln!("ih-load: {err}");
                std::process::exit(1);
            }
        }
    } else {
        match execute(&plan).await {
            Ok(report) => finish(report),
            Err(err) => {
                eprintln!("ih-load: {err}");
                std::process::exit(1);
            }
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
    let p50 = report
        .ttfb_p50_s
        .map(|value| value.to_string())
        .unwrap_or_else(|| "none".to_string());
    let ttfb_p99 = report
        .ttfb_p99_s
        .map(|value| value.to_string())
        .unwrap_or_else(|| "none".to_string());
    println!(
        "elapsed_s={} achieved_rps={} ttfb_p50_s={} ttfb_p99_s={}",
        report.elapsed_s, report.achieved_rps, p50, ttfb_p99
    );
    if !report.passed() {
        std::process::exit(1);
    }
}

fn finish_stream(report: StreamReport) {
    println!(
        "streams={} ok={} errors={}",
        report.opened, report.ok, report.errors
    );
    if report.opened == 0 || report.ok != report.opened || report.errors != 0 {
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
    let mut stream = false;
    let mut api_key = None;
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
            "--api-key" => {
                let key = required(&mut args, "--api-key")?;
                if key.is_empty() || key.bytes().any(|byte| byte == b'\r' || byte == b'\n') {
                    return Err("--api-key is empty or has a line break".to_string());
                }
                api_key = Some(key);
            }
            "--mode" => {
                let mode = required(&mut args, "--mode")?;
                match mode.as_str() {
                    "load" => stream = false,
                    "stream" => stream = true,
                    other => return Err(format!("unknown mode {other}")),
                }
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    let metrics = if stream && metrics.is_none() {
        "127.0.0.1:9".parse().expect("static address")
    } else {
        socket(metrics, "--metrics")?
    };
    Ok(Plan {
        target: socket(target, "--target")?,
        metrics,
        rps: if stream {
            rps.unwrap_or(1)
        } else {
            rps.ok_or("--rps is required")?
        },
        seconds: seconds.ok_or("--seconds is required")?,
        concurrency,
        body_bytes,
        stream,
        api_key,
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
