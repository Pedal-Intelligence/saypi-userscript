/**
 * Everyday English, used for one question only: does a corrected word look
 * like a name when its capital letter proves nothing (at the start of a
 * sentence or in a heading)? It favours words that speech recognition mixes
 * up. It need not be complete, because every offer is optional and rare.
 */
const LIST = `
a about above accept access account across act active actual add address advice advise affect after again against age ago
agree ahead aid air aisle all allow allowed almost alone along already also altar alter although always am amazing among
amount an and animal announce another answer ant any anybody anyone anything anyway apart apartment appear apple apply
appointment april are area aren't argue arm around arrange arrive art article as aside ask asleep assistance assistants
assume at ate attach attend august aunt aural author available average avoid awake aware away awful baby back bad bag bake
bald ball band bank bar bare base basic be beach bean bear beat beautiful became because become bed been beer before began
begin behind being believe below bench berry best better between beyond big bill bird birth bit bite black blew block blood
blue board boarder boat body book boot border bored born both bother bottle bottom bought bowl box boy brake branch brand
brave bread break breakfast breath breathe bridge brief bright bring broke broken brother brought brown budget build
building built burn bus business busy but buy by cake calendar call calm came camera can can't cannot capital captain car
card care carrot carry case cash cat catch cause cell cellar cent center centre certain chain chair chance change chapter
charge cheap check cheese cheque chicken chief child children choice choose chose church circle cite city claim class clean
clear client climb clock close cloth clothes cloud club coach coal coarse coast coat code coffee cold collect college color
colour come comfort comment common community company compare complement complete compliment computer concern condition
confirm connect consider contact contain content continue contract control conversation cook cookie cool copy cord corner
correct cost could couldn't council counsel count country couple courage course court cousin cover crazy create credit crew
cross crowd cry cup current curtain customer cut dad daily damage dance danger dark data date daughter day dead deal dear
death debate december decide decision deep deer defeat definitely degree delay deliver demand depend desert design desk
dessert detail develop did didn't die difference different difficult dinner direct direction director dirty discover discreet
discrete discuss disease dish distance do doctor document does doesn't dog doing dollar don't done door double doubt down
dozen draft drag draw dream dress drink drive drop dry due during dust duty dye each ear early earn earth ease east easy eat
economy edge edit effect effort egg eight either electric elephant eleven else email emergency emigrate emotion employ empty
end energy engine enjoy enough ensure enter entire equal error escape especially evening event eventually ever every
everybody everyone everything evidence exact example excellent except excess exchange excited excuse exercise exit expand
expect expensive experience expert explain express extra eye face fact fail fair faith fall family famous fan far fare farm
fast fat father fault favor favorite favour favourite fear feat feature february feed feel feet fell felt female fence few
field fifteen fifth fifty fight figure file fill film final finally find fine finger finish fir fire firm first fish fit five
fix flat flight floor flour flow flower fly focus follow food foot for force foreign forest forever forget forgot fork form
formally former formerly fort forth forward found four fourth free freeze fresh friday friend from front fruit full fun
function funny fur furniture further future gain game garage garden gas gate gather gave general gentle get gift girl give
glad glass go goal goes going gold gone good goodbye got government grab grade grand grass grate gray great green greet grew
grey grill ground group grow growth guard guess guessed guest guide guy had hadn't hail hair half hall hand handle hang
happen happy hard hare harm has hasn't hat hate have haven't having he he'd he'll he's head heal health hear heard heart
heat heavy heel height hello help her here hers herd hi hidden high hill him himself hire his history hit hmm hold hole
holiday home honest hope horse hospital hot hotel hour house how however huge human hundred hungry hurry hurt husband i i'd
i'll i'm i've ice idea if ignore ill imagine immediate important improve in inch include income increase indeed indoor
industry inform information inside instead insurance insure intend interest interesting internet into invite iron island
issue it it's item its itself jacket jam january job join joke journey judge juice july jump june just keep kept key kick
kid kill kind king kitchen knee knew knife knight knock knot know knowledge known lack lady lake land language large last
late later laugh laundry law lawyer lay lazy lead leader leaf learn least leave led left leg legal lemon lend less lessen
lesson let let's letter level library license lie life lift light like limit line link lion list listen literally little
live lives load loan local lock lone long look loose lord lose loss lost lot loud love low luck lunch machine mad made mail
main make male man manage manager many map march mark market marry master match material matter may maybe me meal mean meant
measure meat medal meddle media medical medicine medium meet meeting member memory men mention menu message met metal meter
middle might mile milk million mind mine minor minute mirror miss missed mistake mix mm model modern mom moment monday money
month mood moon moral morale more morning most mother motor mountain mouse mouth move movie much mum muscle music must my
myself name narrow nation natural nature near nearly necessary neck need negative neighbor neighbour neither nerve never new
news next nice night nine no nobody noise none noon nor normal north nose not note nothing notice november now number nurse
oar object ocean october odd of off offer office officer often oh oil ok okay old on once one online only onto open
operation opinion opportunity option or orange order ordinary ore other our ours ourselves out outside over own owner pack
page paid pail pain paint pair pale pants paper parcel parent park part party pass passed past path patience patient
patients pattern pause pay peace peak pear pedal peek peer pen pencil people pepper per percent perfect perhaps period
permission person personal persuade phone photo pick picture piece pillow pink place plain plan plane planet plant plastic
plate play please plenty plural pocket point pole police polite poll poor popular population pore position positive possible
post potato pound pour power practice practise praise pray precede prefer prepare present president press pressure pretty
prevent prey price pride principal principle print prison private prize probably problem proceed process produce product
profession professor profit program programme progress project promise proof proper protect proud provide public pull pupil
purple purpose push put quality quarter queen question queue quick quiet quit quite quote rabbit race radio rain raise ran
range rap rare rate rather raw reach read ready real realise realize really reason receive recent recipe recognise recognize
recommend record red reduce regret regular reign rein relationship relax release remain remember remind remove rent repair
repeat reply report request require research respect respond rest restaurant result return review rich ride right ring rise
risk river road rock roll roof room root rose rough round route row royal rule run rush sad safe safety said sail salary
sale salt same sand sat saturday sauce save saw say scale scared scene schedule school science sea search season seat second
secret see seed seem seen self sell send sense sent sentence separate september serious serve service set settle seven
several sew shade shake shall shape share sharp she she'd she'll she's sheet shelf shine ship shirt shoe shoot shop shore
short should shoulder shouldn't shout show shower shut sick side sight sign silent silver similar simple since sing single
sink sir sister sit site situation six size skill skin sky slave sleep slow small smart smell smile smoke smooth snow so
soap soar social society sock soft soil sold soldier sole solve some somebody someone something sometimes somewhere son song
soon sore sorry sort soul sound soup source south space speak special speech speed spell spend spoke sport spread spring
square staff stage stair stake stamp stand standard star stare start state station stationary stationery statue status stay
steak steal steel step stick still stomach stone stood stop store storm story straight strange street stress strike strong
student study stuff stupid style subject success such sudden sugar suggest suit suite sum summer sun sunday supply support
suppose sure surface surprise sweet swim switch system table tail take taken tale talk tall task taste taught tax tea teach
teacher team tear technology telephone television tell temperature ten tent term terrible test than thank thanks that
that's the theater theatre their theirs them themselves then there there's therefore these they they'd they'll they're
they've thin thing think third thirsty thirty this those though thought thousand threat three threw throat through throw
thursday thus ticket tide tie tied tight till time tiny tire tired tireless title to today toe together toilet told tomato
tomorrow tone tongue tonight too took tool tooth top total touch tour toward towards towel tower town toy trade traffic
train travel treat tree trip trouble truck true trust truth try tuesday turn twelve twenty twice two type ugly um umbrella
uncle under understand unfortunately unit university unless until up update upon upset us use used useful user usual vacation
vain valley value van vary vegetable vein very victory view village visit voice vote wage wait waist wake walk wall want war
warm warn was wash wasn't waste watch water wave way we we'd we'll we're we've weak wear weather wedding wednesday week
weigh weight welcome well went were weren't west wet what what's whatever wheat wheel when where whether which while whine
white who who's whole whose why wide wife wild will win wind window wine wing winner winter wish with within without woman
women won won't wonder wood word wore work world worn worry worse worst worth would wouldn't wound wow wrap write wrong
wrote yard yeah year yellow yes yesterday yet you you'd you'll you're you've young your yours yourself youth zero zoo
`;

const COMMON = new Set(LIST.trim().split(/\s+/));

/** Include plain inflections, so "stations" and "calling" need no entry. */
export function isCommonEnglish(word: string): boolean {
  const base = word.toLowerCase().replace(/\u2019/g, "'");
  if (COMMON.has(base)) return true;
  for (const suffix of ["'s", "s", "es", "ed", "d", "ing", "ly", "er", "r", "est", "ness", "ment"]) {
    if (!base.endsWith(suffix)) continue;
    const stem = base.slice(0, -suffix.length);
    if (stem.length < 3) continue;
    if (COMMON.has(stem) || COMMON.has(stem + "e")) return true;
    if (/(.)\1$/.test(stem) && COMMON.has(stem.slice(0, -1))) return true;
    if (stem.endsWith("i") && COMMON.has(stem.slice(0, -1) + "y")) return true;
  }
  return false;
}
