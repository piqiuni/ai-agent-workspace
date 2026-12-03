//! Bind the managed Gateway process to a Windows Job Object.
//!
//! The job carries `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: when the last handle to
//! the job closes, every process still in the job is terminated. Windows closes
//! this process's handles even when the desktop shell is force-terminated, so a
//! killed app cannot leave the Gateway (or the CLI processes it spawned) behind.
//! Descendants created after the assignment inherit the job unless they
//! explicitly break away.

#[cfg(target_os = "windows")]
pub struct ManagedProcessJob {
    // Stored as an integer so the Tauri state stays `Send`: raw pointers are
    // neither `Send` nor `Sync`, and this job handle only needs pointer
    // identity, not pointer semantics.
    handle: usize,
}

#[cfg(target_os = "windows")]
impl ManagedProcessJob {
    /// Assign `pid` to a fresh job with kill-on-close semantics.
    pub fn attach(pid: u32) -> Result<Self, String> {
        use std::ffi::c_void;

        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
        };

        let job: HANDLE = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err("CreateJobObjectW failed".to_string());
        }

        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            unsafe { CloseHandle(job) };
            return Err("SetInformationJobObject failed".to_string());
        }

        let process: HANDLE = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
        if process.is_null() {
            unsafe { CloseHandle(job) };
            return Err(format!("OpenProcess failed for Gateway pid {pid}"));
        }
        let assigned = unsafe { AssignProcessToJobObject(job, process) };
        // The job keeps its own reference; this handle is only borrowed here.
        unsafe { CloseHandle(process) };
        if assigned == 0 {
            unsafe { CloseHandle(job) };
            return Err(format!(
                "AssignProcessToJobObject failed for Gateway pid {pid}"
            ));
        }

        Ok(Self {
            handle: job as usize,
        })
    }
}

#[cfg(target_os = "windows")]
impl Drop for ManagedProcessJob {
    fn drop(&mut self) {
        if self.handle != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle as *mut core::ffi::c_void)
            };
            self.handle = 0;
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub struct ManagedProcessJob;

#[cfg(not(target_os = "windows"))]
impl ManagedProcessJob {
    pub fn attach(_pid: u32) -> Result<Self, String> {
        Ok(Self)
    }
}

#[cfg(all(target_os = "windows", test))]
mod tests {
    use super::ManagedProcessJob;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    #[test]
    fn closing_the_job_handle_terminates_the_attached_process() {
        let mut child = Command::new("ping.exe")
            .args(["-n", "60", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long-running test process");
        assert!(
            child.try_wait().expect("inspect child").is_none(),
            "test process exited before the job was attached"
        );

        let job = ManagedProcessJob::attach(child.id()).expect("attach the process job");
        // Windows drops the app's handles on forced termination; dropping here
        // exercises the same last-handle-close path.
        drop(job);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if child.try_wait().expect("inspect child").is_some() {
                return;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("attached process survived after the job handle closed");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
