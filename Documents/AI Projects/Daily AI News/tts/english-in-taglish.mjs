// EXTRA English-in-Taglish words, on top of lexicon/english-in-taglish.json (Mayumi's list, the source of truth).
// Everything not in a lexicon or in one of these lists is read as Tagalog, so when a news script has an English word
// that comes out garbled, add it here (lowercase, space separated). Tagalog lexicon entries always win over this list.
const WORDS = `
ai app apps data database cloud server servers software hardware chip chips gpu cpu model models agent agents chatbot chatbots bot bots prompt prompts
algorithm automation platform platforms startup startups fintech edtech hyperscaler hyperscalers genai deepfake deepfakes livestream
online offline internet website web email mobile phone phones smartphone smartphones gadget gadgets device devices laptop screen
digital cyber cybersecurity security privacy hacker hackers hacking scam scams phishing password passwords login account accounts
open source code coding developer developers engineer engineers engineering programming tech technology innovation
network networks wifi broadband fiber telco telecom telecoms
bank banks payment payments wallet crypto blockchain bitcoin inflation investment investor investors invest funding fund funds venture capital
market markets stock stocks shares revenue profit profits loss earnings sales growth economy economic trade tariff tariffs budget tax taxes
business businesses company companies corporate enterprise enterprises client clients customer customers user users service services product products brand brands
hotels jeep tourism tourist tourists travel booking bookings restaurant restaurants retail ecommerce shopping shop store stores delivery
translation translate translator reviews review feedback rating ratings
news report reports update updates breaking story stories headline headlines article articles press media social video videos post posts
power energy electricity solar nuclear grid utility capacity center centers megawatt megawatts gigawatt gigawatts
job jobs work workers workforce skills skill upskill upskilling reskill reskilling training hire hiring remote hybrid office employee employees salary
policy regulation regulations regulator regulators government senate congress bill bills ban investigation investigations lawsuit court
research study studies survey surveys analysis analyst analysts forecast forecasts trend trends insight insights
health healthcare medical hospital clinic dental doctor patient patients school student students education university college
global local national international regional worldwide
launch launched launches release released releases announce announced announces announcement partnership partnerships partner partners
viral trending influencer influencers content creator creators channel channels stream streaming
daily weekly monthly yearly today tomorrow yesterday morning evening night time times first second third next last latest new old top best
singapore asia asian southeast america american europe european china chinese japan japanese korea korean india
percent percentage pesos dollars euros peso dollar euro centavos
zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen
twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion trillion point
monday tuesday wednesday thursday friday saturday sunday
january february march april june july august september october november december
week month year years developing
cryptography quantum worker subscription tools tool generated powered productive target offerings solutions value employer demand standards fans supply system systems human expertise
access velocity readiness available quarter guidelines personal consumer feature features zone industry metro scammer scammers department group appointment appointments payout payouts builder exclude
infrastructure benchmarks benchmark flights robot robots hack safety interest rate rates city commission click link links episode parameters secure future traffic spending drone voice
meeting uptime copyright okay homework assistant quick researchers researcher factor authentication testing verify official statement labs operations strategy president programs ecosystem
technologies association core tracks launchpad emerging commercial opportunities opportunity management risks risk efficient reasoning independent election memory shutdown warehouse freelancer pilot
projects renewable submarine cable graduate hub campus seller simple comment comments terminal connections connection language mistakes machine learning loop answers questions financial
computing powerful patterns threats real performance control techie version goal asset inquiry transformation finance weekend remittances analytics enroll curriculum environmental wind farm
geothermal brownout transmission foreign cloning lending hallucination reminder reminders discount lunch adjust manager game changer magic file assignment productivity permissions
minutes calculator signal number bag flashlight charge hotline subtitles united nations scientist airline schedule outage provider permit errors final water summer warning misleading record officials
contract valid enforceable problems logging experts fixes vulnerabilities agreement joint heavy rain major delivering schools adopt amid rising chain delays highlights widening gap governments
critics rules supporters changes consumers triple apologized promised full promising needed hospitals predict admissions accurate fraudsters cloned voices messages response extra wow proud panic
congratulations excited bakery orders workshop coral reef applicant focused basically honestly technical explain perfect improvement key takeaway scale backup bottom adapt expert big deal enable
crash restore free trial kits great informed safe plaza outing unemployment impact surveyed chief executive officer institutional support disruption roles structurally disrupted critical migration
monetization policies simulation develop guidance director introduces artists artist remove songs song music authentic owners transfers maintenance tasks monitoring loyalty deployment
prevent goals exposure hijacked strict governance internal controls usage nationwide sovereign requirements leaders sources script tag label page ads ad intro outro dict
sir boss check stay message use call team teams latest overnight live reporter reporters guest guests host hosts anchor segment
`;
const BRANDS = `
openai anthropic claude chatgpt gpt gemini google meta microsoft amazon apple nvidia tesla samsung intel amd qualcomm huawei tsmc oracle ibm salesforce
deepseek deep seek llama mistral grok xai midjourney github linkedin facebook instagram tiktok youtube twitter whatsapp messenger netflix spotify uber grab
shopee lazada stanford harvard mit oxford cambridge wef imf apec
`;
const set = (s) => new Set(s.split(/\s+/).filter(Boolean));
export const EXTRA_ENGLISH = new Set([...set(WORDS), ...set(BRANDS)]);
