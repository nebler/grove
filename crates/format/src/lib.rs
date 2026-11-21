pub mod delta;
pub mod fsck;
pub mod object;
pub mod pack;
pub mod pktline;
pub mod request;
pub mod walk;
pub mod zlib;

pub trait CodedError: std::error::Error {
    fn code(&self) -> &'static str;

    fn cause_code(&self) -> Option<&'static str>;

    fn is_limit(&self) -> bool {
        self.blame() == Blame::Limit
    }

    fn blame(&self) -> Blame;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blame {
    Input,
    Limit,
    Host,
}

impl Blame {
    pub fn name(self) -> &'static str {
        match self {
            Self::Input => "input",
            Self::Limit => "limit",
            Self::Host => "host",
        }
    }
}
