//! FR-EXP-01 노트를 PDF로 내보내기: WebView2의 PrintToPdf로 창을 인쇄 모양(@media print) 그대로 A4 PDF에 쓴다.
//! 무엇을 인쇄할지는 화면 쪽(src/lib/printNote.ts·.css)이 정한다. 노트 파일은 읽지도 쓰지도 않는다.

use std::path::{Path, PathBuf};

use crate::error::{AppError, AppResult};

/// A4 in inches, the unit WebView2 print settings use.
const A4_WIDTH_IN: f64 = 210.0 / 25.4;
const A4_HEIGHT_IN: f64 = 297.0 / 25.4;
/// Same as `@page { margin: 18mm 16mm }` in printNote.css.
const MARGIN_TB_IN: f64 = 18.0 / 25.4;
const MARGIN_LR_IN: f64 = 16.0 / 25.4;
/// A long note with many pictures takes a while; past this the export is given up.
#[cfg(windows)]
const PDF_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

/// Only a `.pdf` file at an absolute path in a folder that exists: the save dialog gives no less.
fn check_pdf_path(path: &str) -> AppResult<PathBuf> {
    let p = Path::new(path);
    let is_pdf = p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if !p.is_absolute() || !is_pdf || p.file_stem().is_none_or(|s| s.is_empty()) {
        return Err(AppError::InvalidName(path.to_string()));
    }
    match p.parent() {
        Some(dir) if dir.is_dir() => Ok(p.to_path_buf()),
        _ => Err(AppError::NotADirectory(path.to_string())),
    }
}

#[tauri::command]
pub async fn print_to_pdf(window: tauri::WebviewWindow, path: String) -> AppResult<()> {
    let target = check_pdf_path(&path)?;
    #[cfg(windows)]
    {
        win::print_to_pdf(&window, target).await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, target);
        Err(AppError::System("PDF 내보내기는 Windows에서만 됩니다".into()))
    }
}

#[cfg(windows)]
mod win {
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;
    use std::sync::mpsc;

    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT, ICoreWebView2_7, ICoreWebView2Environment6,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows::core::{Interface, PCWSTR};

    use super::*;

    type Done = Result<(), String>;

    pub async fn print_to_pdf(window: &tauri::WebviewWindow, path: PathBuf) -> AppResult<()> {
        let (tx, rx) = mpsc::channel::<Done>();
        window
            .with_webview(move |wv| {
                // On the UI thread, where WebView2 must be called; it answers there too.
                // SAFETY: COM calls on the webview's own thread with objects it handed us.
                if let Err(e) = unsafe { start(&wv, &path, tx.clone()) } {
                    let _ = tx.send(Err(e));
                }
            })
            .map_err(|e| AppError::System(e.to_string()))?;
        let done = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(PDF_TIMEOUT))
            .await
            .map_err(|e| AppError::System(e.to_string()))?;
        match done {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => Err(AppError::System(format!("PDF를 만들지 못했습니다: {e}"))),
            Err(_) => Err(AppError::System("PDF를 만드는 데 너무 오래 걸려 멈췄습니다".into())),
        }
    }

    unsafe fn start(
        wv: &tauri::webview::PlatformWebview,
        path: &std::path::Path,
        tx: mpsc::Sender<Done>,
    ) -> Result<(), String> {
        let err = |e: windows::core::Error| e.message().to_string();
        unsafe {
            let core = wv.controller().CoreWebView2().map_err(err)?;
            // PrintToPdf came with WebView2 runtime 1.0.1020 (ICoreWebView2_7).
            let core: ICoreWebView2_7 =
                core.cast().map_err(|_| "WebView2 런타임이 오래되어 PDF로 저장할 수 없습니다".to_string())?;
            let env: ICoreWebView2Environment6 = wv.environment().cast().map_err(err)?;
            let settings = env.CreatePrintSettings().map_err(err)?;
            settings.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT).map_err(err)?;
            settings.SetPageWidth(A4_WIDTH_IN).map_err(err)?;
            settings.SetPageHeight(A4_HEIGHT_IN).map_err(err)?;
            settings.SetMarginTop(MARGIN_TB_IN).map_err(err)?;
            settings.SetMarginBottom(MARGIN_TB_IN).map_err(err)?;
            settings.SetMarginLeft(MARGIN_LR_IN).map_err(err)?;
            settings.SetMarginRight(MARGIN_LR_IN).map_err(err)?;
            settings.SetScaleFactor(1.0).map_err(err)?;
            // Callout, code and heading backgrounds; no page address or date in the margins.
            settings.SetShouldPrintBackgrounds(true).map_err(err)?;
            settings.SetShouldPrintHeaderAndFooter(false).map_err(err)?;
            settings.SetShouldPrintSelectionOnly(false).map_err(err)?;

            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
            let handler = PrintToPdfCompletedHandler::create(Box::new(move |result, ok| {
                let _ = tx.send(match result {
                    Ok(()) if ok => Ok(()),
                    Ok(()) => Err("파일에 쓰지 못했습니다(다른 프로그램이 열고 있거나 쓸 수 없는 위치)".into()),
                    Err(e) => Err(e.message().to_string()),
                });
                Ok(())
            }));
            core.PrintToPdf(PCWSTR(wide.as_ptr()), &settings, &handler).map_err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_path_must_be_an_absolute_pdf_in_a_folder_that_exists() {
        let dir = tempfile::tempdir().unwrap();
        let ok = dir.path().join("제안 목차.pdf");
        assert_eq!(check_pdf_path(ok.to_str().unwrap()).unwrap(), ok);
        let upper = dir.path().join("보고서.PDF");
        assert!(check_pdf_path(upper.to_str().unwrap()).is_ok());

        // Not a PDF, relative, no name, or a folder that isn't there.
        assert!(matches!(check_pdf_path(dir.path().join("a.md").to_str().unwrap()), Err(AppError::InvalidName(_))));
        assert!(matches!(check_pdf_path("상대경로.pdf"), Err(AppError::InvalidName(_))));
        assert!(matches!(check_pdf_path(dir.path().join(".pdf").to_str().unwrap()), Err(AppError::InvalidName(_))));
        let missing = dir.path().join("없는 폴더").join("a.pdf");
        assert!(matches!(check_pdf_path(missing.to_str().unwrap()), Err(AppError::NotADirectory(_))));
    }

    #[test]
    fn page_is_a4_with_the_css_margins() {
        assert!((A4_WIDTH_IN - 8.2677).abs() < 1e-3);
        assert!((A4_HEIGHT_IN - 11.6929).abs() < 1e-3);
        assert!((MARGIN_TB_IN * 25.4 - 18.0).abs() < 1e-9);
        assert!((MARGIN_LR_IN * 25.4 - 16.0).abs() < 1e-9);
    }
}
