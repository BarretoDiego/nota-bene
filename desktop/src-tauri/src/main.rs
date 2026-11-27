#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    selfstream_desktop::run(
        selfstream_desktop::AppSpec {
            slug: "nota-bene",
            legacy_scheme: Some("caderno"),
            display_name: "Nota Bene",
            gateway_port: 48530, // 40000 + 8530
            api_prefixes: &["/v1/"],
            background: true,
        },
        tauri::generate_context!(),
    );
}
