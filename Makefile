# Explorer: common tasks. Needs only Rust (cargo) and the Xcode command line tools (swiftc).

TAURI := src-tauri

.PHONY: run dev test lint app clean

## run: start the optimized app (production mode, same as the bundled app)
run:
	cd $(TAURI) && cargo run --release --features tauri/custom-protocol

## dev: start a debug build of the app
dev:
	cd $(TAURI) && cargo run

## test: Rust unit tests, JS unit tests (JavaScriptCore), headless UI scenarios (light + dark)
test:
	cd $(TAURI) && cargo test
	tests/js/run.sh
	tests/ui-harness/run.sh

## lint: clippy (warnings are errors) and rustfmt check
lint:
	cd $(TAURI) && cargo clippy --all-targets -- -D warnings
	cd $(TAURI) && cargo fmt --check

## app: build Explorer.app (needs tauri-cli) into src-tauri/target/release/bundle/macos/
##      then drag it to /Applications
app:
	@cargo tauri --version >/dev/null 2>&1 || { \
		echo 'tauri-cli is not installed. Install it with: cargo install tauri-cli --version "~2.12" --locked'; \
		echo '(~2.12 matches Rust 1.91; with Rust >= 1.92 you can use --version "^2")'; \
		exit 1; }
	cd $(TAURI) && cargo tauri build

## clean: remove build outputs (Rust target dir and the UI harness build)
clean:
	cd $(TAURI) && cargo clean
	rm -rf tests/ui-harness/.build
