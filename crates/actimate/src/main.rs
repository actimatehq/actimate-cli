//! Runs the Actimate CLI. The first run downloads the program for this system
//! from the project's GitHub releases and compares it with a checksum that is
//! built in here.

mod release;
mod run;
mod store;

use std::process::ExitCode;

fn main() -> ExitCode {
    match start() {
        Ok(code) => code,
        Err(problem) => {
            eprintln!("actimate: {problem}");
            ExitCode::FAILURE
        }
    }
}

fn start() -> Result<ExitCode, String> {
    let program = release::for_this_system()?;
    let folder = store::folder(|name| std::env::var_os(name))?;
    let path = store::get(&folder, &program, |url| {
        eprintln!("actimate: downloading {url}");
        store::download(&store::agent(), url, store::MAX_BYTES)
    })?;
    run::run(&path, std::env::args_os().skip(1))
}
